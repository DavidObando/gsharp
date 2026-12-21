// <copyright file="Issue6353OahuObliviousFlowTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Pipeline
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.IO
import System.Linq
import Xunit

/// Issue #6353: single-graph `ObliviousContainerFlow` tests for Oahu positional
/// records, cross-project dependency propagation, oblivious delegate callbacks,
/// `Task.FromResult(FirstOrDefault)`, oblivious field-like and custom-accessor
/// events, and frozen/mixed-caller/upstream-parity negative controls.
open class Issue6353OahuObliviousFlowTests {
    @Fact
    func PositionalRecordAndCrossProjectSiblingFlow_PropagateAcrossDependenciesAndAnonymousDtos() {
        let dataSource = `using System.Collections.Generic;
using System.Linq;

namespace Microsoft.EntityFrameworkCore
{
    public abstract class DbContext { }
    public abstract class DbSet<TEntity> : IQueryable<TEntity> where TEntity : class
    {
        public abstract System.Type ElementType { get; }
        public abstract System.Linq.Expressions.Expression Expression { get; }
        public abstract IQueryProvider Provider { get; }
        public abstract IEnumerator<TEntity> GetEnumerator();
        System.Collections.IEnumerator System.Collections.IEnumerable.GetEnumerator() => GetEnumerator();
    }
}

namespace OahuData6353
{
    using Microsoft.EntityFrameworkCore;

    public class Book
    {
        public string Asin { get; set; }
        public virtual ICollection<Author> Authors { get; } = new List<Author>();
    }

    public class Author
    {
        public string Name { get; set; }
    }

    public class BooksDbContext : DbContext
    {
        public DbSet<Book> Books { get; set; }
        public DbSet<Author> Authors { get; set; }
    }
}
`
        let coreSource = `using System.Collections.Generic;
using System.Linq;
using OahuData6353;

namespace OahuCore6353
{
    public record AccountAlias(string AccountId, string Alias);

    internal record BookCompositeLists(List<string> BookAsins);

    public class BookLibrary
    {
        public IEnumerable<AccountAlias> GetAliases()
        {
            string alias = null;
            return new[] { new AccountAlias("1", alias) };
        }

        public int Load(BooksDbContext db)
        {
            var bcl = new BookCompositeLists(db.Books.Select(b => b.Asin).ToList());
            List<string> asins = bcl.BookAsins;
            return asins.Count;
        }
    }
}
`
        let cliSource = `#nullable enable
using System;
using System.Collections.Generic;
using System.Linq;
using OahuCore6353;
using OahuData6353;

namespace OahuCli6353
{
    public sealed record LibraryItem
    {
        public string[] Authors { get; init; } = Array.Empty<string>();
    }

    public sealed class LibraryService
    {
        public Dictionary<string, string> ReadAliases(BookLibrary lib)
        {
            var aliases = lib.GetAliases()?.ToDictionary(a => a.AccountId, a => a.Alias, StringComparer.Ordinal)
                ?? new Dictionary<string, string>(StringComparer.Ordinal);
            return aliases;
        }

        public LibraryItem Map(Book book)
        {
            return new LibraryItem
            {
                Authors = book.Authors?.Select(a => a.Name).Where(n => !string.IsNullOrWhiteSpace(n)).ToArray()
                    ?? Array.Empty<string>(),
            };
        }
    }
}
`
        let serverSource = `#nullable enable
using OahuCli6353;

namespace OahuServer6353
{
    public static class Mapper
    {
        public static object ToDto(LibraryItem item) => new { authors = item.Authors };

        public static LibraryItem Make(string[] authors) => new LibraryItem { Authors = authors };

        public static LibraryItem MakeLiteral() => new LibraryItem { Authors = new[] { "A" } };
    }
}
`
        let dataProject = LoadProject(dataSource, "OahuData6353", NullableContextOptions.Disable, nil)
        let dataRef = EmitPeReference(dataProject)
        let coreProject = LoadProject(
            coreSource,
            "OahuCore6353",
            NullableContextOptions.Disable,
            []MetadataReference{dataRef}
        )
        let coreRef = EmitPeReference(coreProject)
        let cliProject = LoadProject(
            cliSource,
            "OahuCli6353",
            NullableContextOptions.Enable,
            []MetadataReference{dataRef, coreRef}
        )
        let cliRef = EmitPeReference(cliProject)
        let serverProject = LoadProject(
            serverSource,
            "OahuServer6353",
            NullableContextOptions.Enable,
            []MetadataReference{dataRef, coreRef, cliRef}
        )
        let allCompilations = []CSharpCompilation{
            dataProject.Compilation,
            coreProject.Compilation,
            cliProject.Compilation,
            serverProject.Compilation
        }
        let TranslateOne = func (project LoadedCSharpProject, deps []CSharpCompilation) string {
            let doc = Assert.Single(project.Documents)
            let context = TranslationContext(
                project.Compilation,
                doc.SemanticModel,
                doc.FilePath,
                siblingCompilations: deps,
                repositoryCompilations: allCompilations
            )
            let unit = CSharpToGSharpTranslator().TranslateDocument(doc, context)
            Assert.DoesNotContain(
                context.Diagnostics,
                (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
            )
            return GSharpPrinter.Print(unit)
        }
        let coreGs = TranslateOne(coreProject, []CSharpCompilation{dataProject.Compilation, coreProject.Compilation})
        let cliGs = TranslateOne(
            cliProject,
            []CSharpCompilation{dataProject.Compilation, coreProject.Compilation, cliProject.Compilation}
        )
        let serverGs = TranslateOne(serverProject, allCompilations)
        Assert.Contains("BookAsins List[string?]", coreGs, StringComparison.Ordinal)
        Assert.Contains("Dictionary[string, string?](StringComparer.Ordinal)", cliGs, StringComparison.Ordinal)
        Assert.Contains("Array.Empty[string?]()", cliGs, StringComparison.Ordinal)
        Assert.Contains("prop Authors []string?", cliGs, StringComparison.Ordinal)
        Assert.Contains("Authors: []string?{\"A\"}", serverGs, StringComparison.Ordinal)
        Assert.Contains("func Make(authors []string?)", serverGs, StringComparison.Ordinal)
        Assert.Contains("authors []string?", serverGs, StringComparison.Ordinal)
    }

    @Fact
    func ObliviousCallbackLambdaAndMethodGroup_AndTaskFromResultFirstOrDefault_BindCleanly() {
        let rendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353Callbacks
{
    public static class HttpClientAmazon
    {
        public static async Task<byte[]> DownloadImageAsync(string url)
        {
            await Task.Yield();
            if (url == null)
            {
                return default;
            }
            return new byte[1];
        }
    }

    public class BookLibrary
    {
        public async Task AddCoverImagesAsync(Func<string, Task<byte[]>> downloadFunc)
        {
            string url = null;
            byte[] img = await downloadFunc(url);
            if (img == null)
            {
                return;
            }
            _ = img.Length;
        }

        public async Task AddCoverImagesDirectAsync(Func<string, Task<byte[]>> downloadFunc)
        {
            string url = null;
            byte[] img = await downloadFunc(url);
            if (img == null)
            {
                return;
            }
            _ = img.Length;
        }

        public async Task RunAsync()
        {
            await AddCoverImagesAsync(url => HttpClientAmazon.DownloadImageAsync(url));
            await AddCoverImagesDirectAsync(HttpClientAmazon.DownloadImageAsync);
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("downloadFunc async (string?) -> []?uint8", rendered, StringComparison.Ordinal)
        AssertBinds(rendered)

        let authRendered = Render(`#nullable enable
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;

namespace Corpus.Issue6353Auth
{
    public sealed class AuthSession
    {
        public string Alias { get; init; } = "";
    }

    public sealed class FakeAuthService
    {
        private readonly List<AuthSession> sessions = new();

        public Task<AuthSession?> GetActiveAsync(string? activeAlias)
        {
            return Task.FromResult(sessions.FirstOrDefault(s => s.Alias == activeAlias));
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains("Task.FromResult[AuthSession?]", authRendered, StringComparison.Ordinal)
        AssertBinds(authRendered)
    }

    @Fact
    func ObliviousFieldLikeAndCustomEvents_CyclicForwarding_Factory_AndStorageCopy_BindCleanly() {
        let uiRendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353Events
{
    public interface IFolderPicker
    {
        event Func<string, Task<string>> BrowseFolderRequested;
        event Func<string, Task<string>> Forwarded;
    }

    public class ViewModel : IFolderPicker
    {
        private Func<string, Task<string>> _handler;
        private event Func<string, Task<string>> _backing;
        public event Func<string, Task<string>> BrowseFolderRequested;
        public string DownloadDirectory { get; set; }

        event Func<string, Task<string>> IFolderPicker.Forwarded
        {
            add { _backing += value; _handler = value; }
            remove { _backing -= value; _handler = null; }
        }

        public async Task BrowseAsync()
        {
            if (BrowseFolderRequested != null)
            {
                string path = await BrowseFolderRequested.Invoke("Pick");
                if (!string.IsNullOrWhiteSpace(path))
                {
                    DownloadDirectory = path;
                }
            }
        }
    }

    public class View
    {
        public void Attach(ViewModel vm, IFolderPicker picker)
        {
            vm.BrowseFolderRequested += BrowseFolderAsync;
            vm.BrowseFolderRequested -= BrowseFolderAsync;
            picker.Forwarded += BrowseFolderAsync;
        }

        private async Task<string> BrowseFolderAsync(string title)
        {
            await Task.Yield();
            if (string.IsNullOrEmpty(title))
            {
                return null;
            }
            return title;
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("event BrowseFolderRequested Func[string, Task[string?]]", uiRendered, StringComparison.Ordinal)
        Assert.Contains(
            "event (IFolderPicker) Forwarded Func[string, Task[string?]]",
            uiRendered,
            StringComparison.Ordinal
        )
        Assert.Contains("event _backing Func[string, Task[string?]]", uiRendered, StringComparison.Ordinal)
        Assert.Contains("DownloadDirectory = path!!", uiRendered, StringComparison.Ordinal)
        AssertBinds(uiRendered)

        let abRendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353CyclicAB
{
    public class Host
    {
        public event Func<Task<string>> A;
        public event Func<Task<string>> B;
        private Func<Task<string>> _saved;
        public Func<Task<string>> SavedProp { get; set; }

#nullable enable
        private static Func<Task<string?>> MakeHandler() => async () =>
        {
            await Task.Yield();
            return null;
        };
#nullable disable

        public void Wire()
        {
            A += B;
            B += A;
            B += MakeHandler();
            _saved = A;
            SavedProp = B;
            var local = A;
            _saved = local;
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("event A Func[Task[string?]]", abRendered, StringComparison.Ordinal)
        Assert.Contains("event B Func[Task[string?]]", abRendered, StringComparison.Ordinal)
        Assert.Contains("var _saved async () -> string?", abRendered, StringComparison.Ordinal)
        Assert.Contains("prop SavedProp async () -> string?", abRendered, StringComparison.Ordinal)
        AssertBinds(abRendered)

        let baRendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353CyclicBA
{
    public class Host
    {
        public event Func<Task<string>> B;
        public event Func<Task<string>> A;

        public void Wire()
        {
            A += B;
            B += A;
            B += async () =>
            {
                await Task.Yield();
                return null;
            };
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("event B Func[Task[string?]]", baRendered, StringComparison.Ordinal)
        Assert.Contains("event A Func[Task[string?]]", baRendered, StringComparison.Ordinal)
        AssertBinds(baRendered)
    }

    @Fact
    func RecursiveDelegateForwarding_ConditionalCall_CustomGenericDelegate_AndPeProviderOverride_BindCleanly() {
        let recursiveRendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353Recursive
{
    public delegate Task<string> CustomHandler<T>(T value);

    public class Host
    {
        public event CustomHandler<Task<object>> CustomEvent;

        public async Task<string> Run(Func<Task<string>> cb, int n)
        {
            if (n > 0)
            {
                return await Run(cb, n - 1);
            }
            return await cb();
        }

        public async Task<string> Ping(Func<Task<string>> cb, int n)
        {
            if (n > 0)
            {
                return await Pong(cb, n - 1);
            }
            return await cb();
        }

        public async Task<string> Pong(Func<Task<string>> cb, int n)
        {
            if (n > 0)
            {
                return await Ping(cb, n - 1);
            }
            return await cb();
        }

        public static void Drive(Host host)
        {
            _ = host?.Run(async () =>
            {
                await Task.Yield();
                return null;
            }, 2);
            _ = host?.Pong(async () =>
            {
                await Task.Yield();
                return null;
            }, 2);
            host.CustomEvent += async (Task<object> input) =>
            {
                await input;
                return null;
            };
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("func Run(cb async () -> string?, n int32)", recursiveRendered, StringComparison.Ordinal)
        Assert.Contains("func Ping(cb async () -> string?, n int32)", recursiveRendered, StringComparison.Ordinal)
        Assert.Contains("func Pong(cb async () -> string?, n int32)", recursiveRendered, StringComparison.Ordinal)
        Assert.Contains("CustomHandler[Task[object]]", recursiveRendered, StringComparison.Ordinal)
        Assert.DoesNotContain("CustomHandler[Task[object?]]", recursiveRendered, StringComparison.Ordinal)
        AssertBinds(recursiveRendered)

        let providerSource = `using System;
using System.Threading.Tasks;

namespace PeProvider6353
{
    public interface IRunner
    {
        event Func<string, Task<string>> Changed;
        Task RunAsync(Func<Task<string>> callback);
    }

    public class BaseRunner : IRunner
    {
        public virtual event Func<string, Task<string>> Changed;

        public virtual async Task RunAsync(Func<Task<string>> callback)
        {
            string value = await callback();
            if (value != null) _ = value.Length;
            if (Changed != null)
            {
                string updated = await Changed("base");
                if (updated != null) _ = updated.Length;
            }
        }

        public static async Task SeedBaseAsync(BaseRunner runner)
        {
            await runner.RunAsync(async () =>
            {
                await Task.Yield();
                return null;
            });
        }
    }
}
`
        let consumerSource = `using System;
using System.Threading.Tasks;
using PeProvider6353;

namespace PeConsumer6353
{
    public class DerivedRunner : BaseRunner
    {
        public override event Func<string, Task<string>> Changed;

        public override async Task RunAsync(Func<Task<string>> callback)
        {
            string value = await callback();
            if (value != null) _ = value.Length;
            if (Changed != null)
            {
                string updated = await Changed("derived");
                if (updated != null) _ = updated.Length;
            }
        }

        public static async Task DriveAsync(DerivedRunner runner)
        {
            runner.Changed += async s =>
            {
                await Task.Yield();
                return s.Length > 0 ? s : null;
            };
            await runner.RunAsync(async () =>
            {
                await Task.Yield();
                return null;
            });
        }
    }
}
`
        let providerProject = LoadProject(providerSource, "PeProvider6353", NullableContextOptions.Disable, nil)
        let providerRef = EmitPeReference(providerProject)
        let consumerProject = LoadProject(
            consumerSource,
            "PeConsumer6353",
            NullableContextOptions.Disable,
            []MetadataReference{providerRef}
        )
        let allCompilations = []CSharpCompilation{providerProject.Compilation, consumerProject.Compilation}
        let providerDoc = Assert.Single(providerProject.Documents)
        let providerCtx = TranslationContext(
            providerProject.Compilation,
            providerDoc.SemanticModel,
            providerDoc.FilePath,
            siblingCompilations: []CSharpCompilation{providerProject.Compilation},
            repositoryCompilations: allCompilations
        )
        let providerGs = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(providerDoc, providerCtx))
        let consumerDoc = Assert.Single(consumerProject.Documents)
        let consumerCtx = TranslationContext(
            consumerProject.Compilation,
            consumerDoc.SemanticModel,
            consumerDoc.FilePath,
            siblingCompilations: allCompilations,
            repositoryCompilations: allCompilations
        )
        let consumerGs = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(consumerDoc, consumerCtx))
        Assert.DoesNotContain(
            providerCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        Assert.DoesNotContain(
            consumerCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        Assert.Contains("async () -> string?", providerGs, StringComparison.Ordinal)
        Assert.Contains("Func[string, Task[string?]]", providerGs, StringComparison.Ordinal)
        Assert.Contains("async () -> string?", consumerGs, StringComparison.Ordinal)
        Assert.Contains("Func[string, Task[string?]]", consumerGs, StringComparison.Ordinal)
    }

    @Fact
    func NegativeControls_DownstreamParity_FrozenContracts_MethodGroup_MixedCaller_AndScopedLocalFunctions() {
        // 1. Standalone vs repository parity: downstream nullable callback cannot rewrite upstream library.
        let libSource = `using System;
using System.Threading.Tasks;

namespace UpstreamLib6353
{
    public class Runner
    {
        public Task<string> Run(Func<Task<string>> cb) => cb();
    }
}
`
        let consumerSource = `using System;
using System.Threading.Tasks;
using UpstreamLib6353;

namespace DownstreamConsumer6353
{
    public static class Driver
    {
        public static Task<string> Call(Runner runner) => runner.Run(async () =>
        {
            await Task.Yield();
            return null;
        });
    }
}
`
        let libProject = LoadProject(libSource, "UpstreamLib6353", NullableContextOptions.Disable, nil)
        let libRef = EmitPeReference(libProject)
        let consumerProject = LoadProject(
            consumerSource,
            "DownstreamConsumer6353",
            NullableContextOptions.Disable,
            []MetadataReference{libRef}
        )
        let libDoc = Assert.Single(libProject.Documents)
        let standaloneCtx = TranslationContext(libProject.Compilation, libDoc.SemanticModel, libDoc.FilePath)
        let standaloneGs = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(libDoc, standaloneCtx))
        let repoCompilations = []CSharpCompilation{libProject.Compilation, consumerProject.Compilation}
        let repoCtx = TranslationContext(
            libProject.Compilation,
            libDoc.SemanticModel,
            libDoc.FilePath,
            siblingCompilations: []CSharpCompilation{libProject.Compilation},
            repositoryCompilations: repoCompilations
        )
        let repoGs = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(libDoc, repoCtx))
        Assert.Equal(standaloneGs, repoGs)
        Assert.Contains("func Run(cb async () -> string)", repoGs, StringComparison.Ordinal)
        Assert.DoesNotContain("async () -> string?", repoGs, StringComparison.Ordinal)

        let consumerDoc = Assert.Single(consumerProject.Documents)
        let consumerCtx = TranslationContext(
            consumerProject.Compilation,
            consumerDoc.SemanticModel,
            consumerDoc.FilePath,
            siblingCompilations: repoCompilations,
            repositoryCompilations: repoCompilations
        )
        let _ = CSharpToGSharpTranslator().TranslateDocument(consumerDoc, consumerCtx)
        Assert.Contains(
            consumerCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "upstream oblivious delegate parameter 'cb'",
                StringComparison.Ordinal
            ) == true
        )

        // 2. Frozen external metadata interface + cached replay on every fresh TranslationContext.
        let externalIfaceSource = `#nullable enable
using System;
using System.Threading.Tasks;

namespace ExternalFrozen6353
{
    public interface IFrozenRunner
    {
        event Func<string, Task<string>> Changed;
        Task RunAsync(Func<Task<string>> callback);
    }
}
`
        let implSource = `using System;
using System.Threading.Tasks;
using ExternalFrozen6353;

namespace ImplFrozen6353
{
    public class BaseRunner
    {
        public event Func<string, Task<string>> Changed;

        public async Task RunAsync(Func<Task<string>> callback)
        {
            _ = await callback();
        }
    }

    public class DerivedRunner : BaseRunner, IFrozenRunner
    {
        public async Task DriveAsync()
        {
            Changed += async s =>
            {
                await Task.Yield();
                return null;
            };
            await RunAsync(async () =>
            {
                await Task.Yield();
                return null;
            });
        }
    }
}
`
        let extProject = LoadProject(externalIfaceSource, "ExternalFrozen6353", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let implProject = LoadProject(
            implSource,
            "ImplFrozen6353",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )
        let implDoc = Assert.Single(implProject.Documents)
        let firstCtx = TranslationContext(implProject.Compilation, implDoc.SemanticModel, implDoc.FilePath)
        let _ = CSharpToGSharpTranslator().TranslateDocument(implDoc, firstCtx)
        let secondCtx = TranslationContext(implProject.Compilation, implDoc.SemanticModel, implDoc.FilePath)
        let _ = CSharpToGSharpTranslator().TranslateDocument(implDoc, secondCtx)
        for ctx in[]TranslationContext{firstCtx, secondCtx} {
            Assert.Contains(
                ctx.Diagnostics,
                (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                    "oblivious event 'Changed'",
                    StringComparison.Ordinal
                ) == true &&
                    d.Message?.Contains("unmodifiable member", StringComparison.Ordinal) == true
            )
            Assert.Contains(
                ctx.Diagnostics,
                (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                    "oblivious delegate parameter 'callback'",
                    StringComparison.Ordinal
                ) == true &&
                    d.Message?.Contains("unmodifiable member", StringComparison.Ordinal) == true
            )
        }

        // 3. Owning method converted via method-group pins signature -> Unsupported.
        let methodGroupDiags = TranslateDiagnostics(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353MethodGroup
{
    public class Host
    {
        public void Run(Func<Task<string>> cb) { _ = cb; }

        public void Store(Func<Task<string>> handler) { _ = handler; }

        public event Func<Task<string>> Changed
        {
            add { Store(value); }
            remove { }
        }

        public void Drive()
        {
            Action<Func<Task<string>>> savedRun = Run;
            Action<Func<Task<string>>> savedStore = Store;
            savedRun(async () => { await Task.Yield(); return "ok"; });
            savedStore(async () => { await Task.Yield(); return "ok"; });
            Run(async () => { await Task.Yield(); return null; });
            Changed += async () => { await Task.Yield(); return null; };
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            methodGroupDiags,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious delegate parameter 'cb'",
                StringComparison.Ordinal
            ) == true &&
                d.Message?.Contains("method-group", StringComparison.Ordinal) == true
        )
        Assert.Contains(
            methodGroupDiags,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious event 'Changed'",
                StringComparison.Ordinal
            ) == true &&
                d.Message?.Contains("method-group", StringComparison.Ordinal) == true
        )

        // 4. Mixed-caller conflict (fixed non-null method group + nullable lambda) -> Unsupported.
        let mixedDiags = TranslateDiagnostics(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353MixedCaller
{
    public class Host
    {
#nullable enable
        public static Task<string> FixedNonNull() => Task.FromResult("ok");
#nullable disable

        public void Run(Func<Task<string>> cb) { _ = cb; }

        public void Drive()
        {
            Run(FixedNonNull);
            Run(async () =>
            {
                await Task.Yield();
                return null;
            });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            mixedDiags,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious delegate parameter 'cb'",
                StringComparison.Ordinal
            ) == true &&
                d.Message?.Contains("mixed caller/subscriber", StringComparison.Ordinal) == true
        )

        // 5. Distinct same-name local functions in different scopes do not collide.
        let localFnRendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353LocalFunctions
{
    public static class Sample
    {
        public static async Task Drive(bool flag)
        {
            if (flag)
            {
                async Task<string> Run(Func<Task<string>> cb) => await cb();
                _ = await Run(async () =>
                {
                    await Task.Yield();
                    return flag ? "ok" : null;
                });
            }
            else
            {
                async Task<string> Run(Func<Task<string>> cb) => await cb();
                _ = await Run(() => Task.FromResult("ok"));
            }
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("async () -> string?", localFnRendered, StringComparison.Ordinal)
        Assert.Contains("async () -> string)", localFnRendered, StringComparison.Ordinal)
        AssertBinds(localFnRendered)
    }

    @Fact
    func ReviewRound1Regressions_LongChainConvergence_ReadOnlyConsumer_NullableExternalSink_AndDelegateVariance() {
        // 1. 10-field chain of Func<Task<string>> with a fixed non-null method group on f0:
        // must converge past 8 passes and report Unsupported across the whole chain.
        let chainDiags = TranslateDiagnostics(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353LongChain
{
    public class Chain
    {
#nullable enable
        private static Task<string> FixedNonNull() => Task.FromResult("ok");
#nullable disable

        private Func<Task<string>> f0;
        private Func<Task<string>> f1;
        private Func<Task<string>> f2;
        private Func<Task<string>> f3;
        private Func<Task<string>> f4;
        private Func<Task<string>> f5;
        private Func<Task<string>> f6;
        private Func<Task<string>> f7;
        private Func<Task<string>> f8;
        private Func<Task<string>> f9;

        public void Wire()
        {
            f0 = FixedNonNull;
            f0 = async () => { await Task.Yield(); return null; };
            f1 = f0; f1 = async () => { await Task.Yield(); return null; };
            f2 = f1; f2 = async () => { await Task.Yield(); return null; };
            f3 = f2; f3 = async () => { await Task.Yield(); return null; };
            f4 = f3; f4 = async () => { await Task.Yield(); return null; };
            f5 = f4; f5 = async () => { await Task.Yield(); return null; };
            f6 = f5; f6 = async () => { await Task.Yield(); return null; };
            f7 = f6; f7 = async () => { await Task.Yield(); return null; };
            f8 = f7; f8 = async () => { await Task.Yield(); return null; };
            f9 = f8; f9 = async () => { await Task.Yield(); return null; };
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            chainDiags,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "'f9'",
                StringComparison.Ordinal
            ) == true
        )

        // 2. Read-only consumer with NO local nullable writes reading a dependency's promoted
        // container must still assert element dereferences and preserve anonymous DTO element types.
        let providerSource = `using System.Collections.Generic;
using System.Linq;

namespace Microsoft.EntityFrameworkCore
{
    public abstract class DbContext { }
    public abstract class DbSet<TEntity> : IQueryable<TEntity> where TEntity : class
    {
        public abstract System.Type ElementType { get; }
        public abstract System.Linq.Expressions.Expression Expression { get; }
        public abstract IQueryProvider Provider { get; }
        public abstract IEnumerator<TEntity> GetEnumerator();
        System.Collections.IEnumerator System.Collections.IEnumerable.GetEnumerator() => GetEnumerator();
    }
}

namespace ReadOnlyDepData6353
{
    using Microsoft.EntityFrameworkCore;

    public class Author { public string Name { get; set; } }
    public class Book { public virtual ICollection<Author> Authors { get; } = new List<Author>(); }
    public class BooksDbContext : DbContext { public DbSet<Book> Books { get; set; } public DbSet<Author> Authors { get; set; } }
}
`
        let midSource = `#nullable enable
using System;
using System.Linq;
using ReadOnlyDepData6353;

namespace ReadOnlyDepMid6353
{
    public sealed record LibraryItem
    {
        public string[] Authors { get; init; } = Array.Empty<string>();
    }

    public static class Builder
    {
        public static LibraryItem Map(Book book) => new LibraryItem
        {
            Authors = book.Authors.Select(a => a.Name).ToArray(),
        };
    }
}
`
        let readerSource = `#nullable enable
using ReadOnlyDepMid6353;

namespace ReadOnlyConsumer6353
{
    public static class Reader
    {
        public static int FirstLength(LibraryItem item) => item.Authors[0].Length;

        public static object ToDto(LibraryItem item) => new { authors = item.Authors };
    }
}
`
        let depData = LoadProject(providerSource, "ReadOnlyDepData6353", NullableContextOptions.Disable, nil)
        let depDataRef = EmitPeReference(depData)
        let depMid = LoadProject(
            midSource,
            "ReadOnlyDepMid6353",
            NullableContextOptions.Enable,
            []MetadataReference{depDataRef}
        )
        let depMidRef = EmitPeReference(depMid)
        let readerProject = LoadProject(
            readerSource,
            "ReadOnlyConsumer6353",
            NullableContextOptions.Enable,
            []MetadataReference{depDataRef, depMidRef}
        )
        let readerDoc = Assert.Single(readerProject.Documents)
        let readerCtx = TranslationContext(
            readerProject.Compilation,
            readerDoc.SemanticModel,
            readerDoc.FilePath,
            siblingCompilations: []CSharpCompilation{depData.Compilation, depMid.Compilation, readerProject.Compilation}
        )
        let readerGs = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(readerDoc, readerCtx))
        Assert.DoesNotContain(
            readerCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        Assert.Contains("item.Authors[0]!!.Length", readerGs, StringComparison.Ordinal)
        Assert.Contains("authors []string?", readerGs, StringComparison.Ordinal)

        // 3. Passing an oblivious Func<Task<string>> field initialized with a null-returning lambda
        // to external Register(Func<Task<string?>>) must promote cleanly with 0 Unsupported.
        let externalNullableSinkSource = `#nullable enable
using System;
using System.Threading.Tasks;

namespace ExternalNullableSink6353
{
    public static class Registry
    {
        public static void Register(Func<Task<string?>> callback) { _ = callback; }
    }
}
`
        let callerSource = `using System;
using System.Threading.Tasks;
using ExternalNullableSink6353;

namespace CallerNullableSink6353
{
    public class Host
    {
        private Func<Task<string>> _cb;

        public void Drive()
        {
            _cb = async () =>
            {
                await Task.Yield();
                return null;
            };
            Registry.Register(_cb);
        }
    }
}
`
        let extSinkProj = LoadProject(
            externalNullableSinkSource,
            "ExternalNullableSink6353",
            NullableContextOptions.Enable,
            nil
        )
        let extSinkRef = EmitPeReference(extSinkProj)
        let callerProj = LoadProject(
            callerSource,
            "CallerNullableSink6353",
            NullableContextOptions.Disable,
            []MetadataReference{extSinkRef}
        )
        let callerDoc = Assert.Single(callerProj.Documents)
        let callerCtx = TranslationContext(callerProj.Compilation, callerDoc.SemanticModel, callerDoc.FilePath)
        let callerGs = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(callerDoc, callerCtx))
        Assert.DoesNotContain(
            callerCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        Assert.Contains("async () -> string?", callerGs, StringComparison.Ordinal)

        // 4. Direct covariant delegate return: Run(Func<string> cb) with Run(Fixed) and Run(() => null)
        // widens cleanly to () -> string? and binds, while invariant Task<string> still conflicts.
        let covariantRendered = Render(`using System;

namespace Corpus.Issue6353CovariantReturn
{
    public class Host
    {
#nullable enable
        public static string Fixed() => "ok";
#nullable disable

        public string Run(Func<string> cb) => cb();

        public void Drive()
        {
            _ = Run(Fixed);
            _ = Run(() => null);
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("func Run(cb () -> string?)", covariantRendered, StringComparison.Ordinal)
        AssertBinds(covariantRendered)

        // 5. Contravariant delegate input under #nullable enable: Action<string?> -> Action<string>
        // is valid contravariance and must report 0 Unsupported and bind cleanly.
        let contravariantRendered = Render(`#nullable enable
using System;

namespace Corpus.Issue6353ContravariantInput
{
    public static class Sample
    {
        public static void Accept(Action<string> cb) => cb("ok");

        public static void Drive()
        {
            Action<string?> handler = s => { _ = s; };
            Accept(handler);
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains("func Accept(cb (string) -> void)", contravariantRendered, StringComparison.Ordinal)
        AssertBinds(contravariantRendered)
    }

    @Fact
    func ReviewRound2Regressions_NestedVariance_EchoDelegate_ConditionalArms_Envelopes_Conversions_Projections_Locals_AndSharedAnonymousShape() {
        // 1. Nested variance composition under #nullable enable:
        // Action<Func<string?>> -> Action<Func<string>> and Func<IComparer<string?>> -> Func<IComparer<string>>.
        let nestedVarianceRendered = Render(`#nullable enable
using System;
using System.Collections.Generic;

namespace Corpus.Issue6353NestedVariance
{
    public static class Sample
    {
        public static void TakeAction(Action<Func<string>> cb) => cb(() => "ok");
        public static void TakeComparerFactory(Func<IComparer<string>> factory) { _ = factory(); }

        public static void Drive(Action<Func<string?>> nullableAction, Func<IComparer<string?>> nullableFactory)
        {
            TakeAction(nullableAction);
            TakeComparerFactory(nullableFactory);
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains("func TakeAction(cb (() -> string) -> void)", nestedVarianceRendered, StringComparison.Ordinal)
        AssertBinds(nestedVarianceRendered)

        // 2. Delegate whose type parameter appears in both input and return (`delegate T Echo<T>(T value)`):
        // mixing fixed non-null method group `Fixed` with nullable lambda must freeze and report Unsupported.
        let echoDiags = TranslateDiagnostics(`using System;

namespace Corpus.Issue6353EchoDelegate
{
    public delegate T Echo<T>(T value);

    public class Host
    {
#nullable enable
        public static string Fixed(string value) => value.Trim();
#nullable disable

        public string Run(Echo<string> cb) => cb("ok");

        public void Drive()
        {
            _ = Run(Fixed);
            _ = Run(value => null);
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            echoDiags,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious delegate parameter 'cb'",
                StringComparison.Ordinal
            ) == true &&
                d.Message?.Contains("mixed caller/subscriber", StringComparison.Ordinal) == true
        )

        // 3. Conditional / coalesce / switch arms with fixed non-null fields must be inspected individually.
        let conditionalArmDiags = TranslateDiagnostics(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353ConditionalMixedCaller
{
    public class Host
    {
#nullable enable
        private readonly Func<Task<string>> _fixedA = () => Task.FromResult("a");
        private readonly Func<Task<string>> _fixedB = () => Task.FromResult("b");
#nullable disable

        public void Run(Func<Task<string>> cb) { _ = cb; }

        public void Drive(bool flag)
        {
            Run(flag ? _fixedA : _fixedB);
            Run(async () => { await Task.Yield(); return null; });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            conditionalArmDiags,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious delegate parameter 'cb'",
                StringComparison.Ordinal
            ) == true &&
                d.Message?.Contains("mixed caller/subscriber", StringComparison.Ordinal) == true
        )

        // 4. Retained async envelopes (`ValueTask<object>` and nested `ValueTask<Task<string>>`) on the
        // exact-target lambda path (overloaded callee): must promote the inner result, never the outer envelope.
        let envelopeRendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353RetainedEnvelope
{
    public class Host
    {
        public void RunValueTask(Func<ValueTask<object>> cb) { _ = cb; }
        public void RunValueTask(Func<ValueTask<int>> cb) { _ = cb; }
        public void RunNestedTask(Func<ValueTask<Task<string>>> cb) { _ = cb; }
        public void RunNestedTask(Func<ValueTask<int>> cb) { _ = cb; }

        public void Drive(bool flag)
        {
            RunValueTask(async () =>
            {
                await Task.Yield();
                return flag ? "ok" : null;
            });
            RunNestedTask(async () =>
            {
                await Task.Yield();
                return flag ? Task.FromResult("ok") : null;
            });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("async func () ValueTask[object?]", envelopeRendered, StringComparison.Ordinal)
        Assert.DoesNotContain("ValueTask[object]?", envelopeRendered, StringComparison.Ordinal)
        Assert.Contains("async func () ValueTask[Task[string]?]", envelopeRendered, StringComparison.Ordinal)
        Assert.DoesNotContain("ValueTask[Task[string]]?", envelopeRendered, StringComparison.Ordinal)
        AssertBinds(envelopeRendered)

        // 5. User-defined implicit conversion `Source? -> Target` returning non-null Target under #nullable enable:
        // must NOT copy operand's nullable annotation or report Unsupported.
        let conversionRendered = Render(`#nullable enable
using System;

namespace Corpus.Issue6353ConversionReturn
{
    public sealed class Source { }

    public sealed class Target
    {
        public static implicit operator Target(Source? source) => new Target();
    }

    public static class Sample
    {
        public static void Accept(Func<Target> factory) { _ = factory(); }

        public static void Drive(Source? source)
        {
            Accept(() => source);
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains("func Accept(factory () -> Target)", conversionRendered, StringComparison.Ordinal)
        AssertBinds(conversionRendered)

        // 6 & 7. Lambda and method-group return projection from Dictionary<string, string?>
        // into oblivious Func<IEnumerable<KeyValuePair<string, string>>> (and async Task<...>).
        let projectionRendered = Render(`using System;
using System.Collections.Generic;
using System.Threading.Tasks;

namespace Corpus.Issue6353ReturnProjection
{
    public class Host
    {
#nullable enable
        private static Dictionary<string, string?> GetDict() => new Dictionary<string, string?>();
#nullable disable

        public void TakeLambda(Func<IEnumerable<KeyValuePair<string, string>>> provider) { _ = provider(); }
        public void TakeAsyncLambda(Func<Task<IEnumerable<KeyValuePair<string, string>>>> provider) { _ = provider(); }
        public void TakeMethodGroup(Func<IEnumerable<KeyValuePair<string, string>>> provider) { _ = provider(); }

        public void Drive()
        {
            TakeLambda(() => GetDict());
            TakeAsyncLambda(async () => { await Task.Yield(); return GetDict(); });
            TakeMethodGroup(GetDict);
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            "func TakeLambda(provider () -> IEnumerable[KeyValuePair[string, string?]])",
            projectionRendered,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "func TakeAsyncLambda(provider async () -> IEnumerable[KeyValuePair[string, string?]])",
            projectionRendered,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "func TakeMethodGroup(provider () -> IEnumerable[KeyValuePair[string, string?]])",
            projectionRendered,
            StringComparison.Ordinal
        )
        AssertBinds(projectionRendered)

        // 8. Oblivious local forwarding into delegate return promotes `cb` to `() -> string?`,
        // while a narrowed local read stays non-null `() -> string`.
        let localForwardRendered = Render(`using System;

namespace Corpus.Issue6353ObliviousLocalForward
{
    public class Host
    {
        public void TakeNullable(Func<string> cb) { _ = cb(); }
        public void TakeNarrowed(Func<string> cb) { _ = cb(); }

        public void Drive()
        {
            TakeNullable(() =>
            {
                string value = null;
                return value;
            });
            TakeNarrowed(() =>
            {
                string value = null;
                if (value != null)
                {
                    return value;
                }
                return "fallback";
            });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("func TakeNullable(cb () -> string?)", localForwardRendered, StringComparison.Ordinal)
        Assert.Contains("func TakeNarrowed(cb () -> string)", localForwardRendered, StringComparison.Ordinal)
        AssertBinds(localForwardRendered)

        // 9. Shared anonymous-shape contract across multiple creations in an enabled consumer:
        // `new[] { new { authors = item.Authors }, new { authors = Array.Empty<string>() } }`
        // must synthesize ONE single data class with `authors []string?` and spell `Array.Empty[string?]()`.
        let depDataSource = `using System.Collections.Generic;
using System.Linq;

namespace Microsoft.EntityFrameworkCore
{
    public abstract class DbContext { }
    public abstract class DbSet<TEntity> : IQueryable<TEntity> where TEntity : class
    {
        public abstract System.Type ElementType { get; }
        public abstract System.Linq.Expressions.Expression Expression { get; }
        public abstract IQueryProvider Provider { get; }
        public abstract IEnumerator<TEntity> GetEnumerator();
        System.Collections.IEnumerator System.Collections.IEnumerable.GetEnumerator() => GetEnumerator();
    }
}

namespace AnonData6353
{
    using Microsoft.EntityFrameworkCore;

    public class Author { public string Name { get; set; } }
    public class Book { public virtual ICollection<Author> Authors { get; } = new List<Author>(); }
    public class BooksDbContext : DbContext { public DbSet<Book> Books { get; set; } public DbSet<Author> Authors { get; set; } }
}
`
        let depMidSource = `#nullable enable
using System;
using System.Linq;
using AnonData6353;

namespace AnonMid6353
{
    public sealed record LibraryItem
    {
        public string[] Authors { get; init; } = Array.Empty<string>();
    }

    public static class Builder
    {
        public static LibraryItem Map(Book book) => new LibraryItem
        {
            Authors = book.Authors.Select(a => a.Name).ToArray(),
        };
    }
}
`
        let consumerSource = `#nullable enable
using System;
using AnonMid6353;

namespace AnonConsumer6353
{
    public static class Mapper
    {
        public static object[] Build(LibraryItem item) => new[]
        {
            new { authors = item.Authors },
            new { authors = Array.Empty<string>() },
        };
    }
}
`
        let depData = LoadProject(depDataSource, "AnonData6353", NullableContextOptions.Disable, nil)
        let depDataRef = EmitPeReference(depData)
        let depMid = LoadProject(
            depMidSource,
            "AnonMid6353",
            NullableContextOptions.Enable,
            []MetadataReference{depDataRef}
        )
        let depMidRef = EmitPeReference(depMid)
        let consumerProj = LoadProject(
            consumerSource,
            "AnonConsumer6353",
            NullableContextOptions.Enable,
            []MetadataReference{depDataRef, depMidRef}
        )
        let consumerDoc = Assert.Single(consumerProj.Documents)
        let consumerCtx = TranslationContext(
            consumerProj.Compilation,
            consumerDoc.SemanticModel,
            consumerDoc.FilePath,
            siblingCompilations: []CSharpCompilation{depData.Compilation, depMid.Compilation, consumerProj.Compilation}
        )
        let consumerGs = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(consumerDoc, consumerCtx))
        Assert.DoesNotContain(
            consumerCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        Assert.Contains("authors []string?", consumerGs, StringComparison.Ordinal)
        Assert.DoesNotContain("authors []string)", consumerGs, StringComparison.Ordinal)
        Assert.Contains("Array.Empty[string?]()", consumerGs, StringComparison.Ordinal)
        let dataClassCount = consumerGs.Split("data class ").Length - 1
        Assert.Equal(1, dataClassCount)
    }

    @Fact
    func ReviewRound3Regressions_LeafCastFreeze_PerPositionFreeze_ConversionReturn_ArmProjection_AndEchoLambdaParam() {
        // 1a. Enabled Func<Task<string>> parameters reaching oblivious Run only via conditional arms
        // must be discovered as fixed contracts and report Unsupported when mixed with a null lambda.
        let paramArmDiags = TranslateDiagnostics(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353ParamArms
{
    public class Host
    {
        public void Run(Func<Task<string>> cb) { _ = cb; }

#nullable enable
        public void Drive(bool flag, Func<Task<string>> a, Func<Task<string>> b)
        {
            Run(flag ? a : b);
            Run(async () => { await Task.Yield(); return null!; });
        }
#nullable disable

        public void DriveNull()
        {
            Run(async () => { await Task.Yield(); return null; });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            paramArmDiags,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious delegate parameter 'cb'",
                StringComparison.Ordinal
            ) == true &&
                d.Message?.Contains("mixed caller/subscriber", StringComparison.Ordinal) == true
        )

        // 1b. Identity/reference cast around a fixed enabled delegate `(Func<Task<string>>)fixedHandler`
        // must be unwrapped in freeze discovery and conflict detection.
        let castFixedDiags = TranslateDiagnostics(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353CastFixed
{
    public class Host
    {
        public void Run(Func<Task<string>> cb) { _ = cb; }

#nullable enable
        public void Drive(Func<Task<string>> fixedHandler)
        {
            Run((Func<Task<string>>)fixedHandler);
        }
#nullable disable

        public void DriveNull()
        {
            Run(async () => { await Task.Yield(); return null; });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            castFixedDiags,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious delegate parameter 'cb'",
                StringComparison.Ordinal
            ) == true &&
                d.Message?.Contains("mixed caller/subscriber", StringComparison.Ordinal) == true
        )

        // 2. Per-position freeze: external Register(Func<Task<string?[]>>) freezes the non-null array
        // position ("0.0") while allowing element promotion ("0.0.0") on an oblivious Func<Task<string[]>> source.
        let extArraySinkSource = `#nullable enable
using System;
using System.Collections.Generic;
using System.Threading.Tasks;

namespace ExternalArraySink6353
{
    public static class Registry
    {
        public static void RegisterArray(Func<Task<string?[]>> callback) { _ = callback; }
        public static void RegisterList(Func<Task<List<string?>>> callback) { _ = callback; }
    }
}
`
        let callerArraySinkSource = `using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using ExternalArraySink6353;

namespace CallerArraySink6353
{
    public class Host
    {
        private Func<Task<string[]>> _arrCb;
        private Func<Task<List<string>>> _listCb;

        public void Drive()
        {
            _arrCb = async () =>
            {
                await Task.Yield();
                return new string[] { null };
            };
            Registry.RegisterArray(_arrCb);

            _listCb = async () =>
            {
                await Task.Yield();
                return new List<string> { null };
            };
            Registry.RegisterList(_listCb);
        }
    }
}
`
        let extArrayProj = LoadProject(extArraySinkSource, "ExternalArraySink6353", NullableContextOptions.Enable, nil)
        let extArrayRef = EmitPeReference(extArrayProj)
        let callerArrayProj = LoadProject(
            callerArraySinkSource,
            "CallerArraySink6353",
            NullableContextOptions.Disable,
            []MetadataReference{extArrayRef}
        )
        let callerArrayDoc = Assert.Single(callerArrayProj.Documents)
        let callerArrayCtx = TranslationContext(
            callerArrayProj.Compilation,
            callerArrayDoc.SemanticModel,
            callerArrayDoc.FilePath
        )
        let callerArrayGs = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(callerArrayDoc, callerArrayCtx)
        )
        Assert.DoesNotContain(
            callerArrayCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        Assert.Contains("async () -> []string?", callerArrayGs, StringComparison.Ordinal)
        Assert.Contains("async () -> List[string?]", callerArrayGs, StringComparison.Ordinal)

        // 3. Enabled implicit conversion returning List<string?> passed via lambda to oblivious Func<List<string>>.
        let convListRendered = Render(`using System;
using System.Collections.Generic;

namespace Corpus.Issue6353ConversionListReturn
{
#nullable enable
    public sealed class Box
    {
        public static implicit operator List<string?>(Box box) => new List<string?> { null };
    }
#nullable disable

    public class Host
    {
        public void Take(Func<List<string>> cb) { _ = cb(); }

        public void Drive(Box box)
        {
            Take(() => box);
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("func Take(cb () -> List[string?])", convListRendered, StringComparison.Ordinal)
        AssertBinds(convListRendered)

        // 4. Conditional arm projection before merge: `flag ? GetDict() : Enumerable.Empty<...>()`
        // targeting oblivious Func<IEnumerable<KeyValuePair<string, string>>>.
        let armProjRendered = Render(`using System;
using System.Collections.Generic;
using System.Linq;

namespace Corpus.Issue6353ArmProjection
{
    public class Host
    {
#nullable enable
        private static Dictionary<string, string?> GetDict() => new Dictionary<string, string?>();
#nullable disable

        public void Take(Func<IEnumerable<KeyValuePair<string, string>>> provider) { _ = provider(); }

        public void Drive(bool flag)
        {
            Take(() => flag ? GetDict() : Enumerable.Empty<KeyValuePair<string, string>>());
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            "func Take(provider () -> IEnumerable[KeyValuePair[string, string?]])",
            armProjRendered,
            StringComparison.Ordinal
        )
        AssertBinds(armProjRendered)

        // 5. Shared delegate input/return type parameter (`delegate T Echo<T>(T value)`):
        // promoting Run(Echo<string> cb) to Echo<string?> must also promote the lambda parameter `value` to `string?`.
        let echoLambdaRendered = Render(`using System;

namespace Corpus.Issue6353EchoLambdaParam
{
    public delegate T Echo<T>(T value);

    public class Host
    {
        public string Run(Echo<string> cb) => cb("ok");

        public void Drive()
        {
            _ = Run(value => null);
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("func Run(cb Echo[string?])", echoLambdaRendered, StringComparison.Ordinal)
        Assert.Contains("(value string?) ->", echoLambdaRendered, StringComparison.Ordinal)
        AssertBinds(echoLambdaRendered)
    }

    @Fact
    func ReviewRound4Regressions_LambdaInArmOrCast_ExpressionLambdaRuntimeNull_AndHierarchyReturnSinkProjection() {
        // 1. Lambdas inside conditional/switch arms or transparent casts must resolve their
        // promoted delegate sink without inserting spurious `value!!`.
        let armAndCastRendered = Render(`using System;

namespace Corpus.Issue6353LambdaInArmsAndCast
{
    public static class Host
    {
        public static string Take(Func<string> cb) => cb();

        public static string Drive(bool flag)
        {
            string value = null;
            var a = Take(flag ? (Func<string>)(() => { return value; }) : (() => { return "ok"; }));
            var b = Take(flag switch { true => () => value, _ => () => "ok" });
            return a ?? b ?? "nil";
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("func Take(cb () -> string?)", armAndCastRendered, StringComparison.Ordinal)
        Assert.DoesNotContain("value!!", armAndCastRendered, StringComparison.Ordinal)
        AssertBinds(armAndCastRendered)

        // 2. Execution regression: oblivious `string value = null; Take(() => value)` must NOT
        // emit `value!!` and must return null at runtime instead of throwing NullReferenceException.
        let execRendered = Render(`using System;

namespace Corpus.Issue6353ExprLambdaNullExec
{
    public static class Host
    {
        public static string Take(Func<string> cb)
        {
            var r = cb();
            return r == null ? "null-ok" : r;
        }

        public static string Run()
        {
            string value = null;
            return Take(() => value);
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("func Take(cb () -> string?)", execRendered, StringComparison.Ordinal)
        Assert.DoesNotContain("value!!", execRendered, StringComparison.Ordinal)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            execRendered,
            "Console.WriteLine(Corpus.Issue6353ExprLambdaNullExec.Host.Run())",
            "null-ok"
        )

        // 3. Hierarchy projection of promoted lambda sink positions into `new Dictionary<string, string>()`
        // for both expression-bodied and block-bodied/async callers returning into
        // `Func<IEnumerable<KeyValuePair<string, string>>>` / `Func<Task<IEnumerable<KeyValuePair<string, string>>>>`.
        let hierarchySinkRendered = Render(`using System;
using System.Collections.Generic;
using System.Threading.Tasks;

namespace Corpus.Issue6353HierarchyReturnSink
{
    public class Host
    {
#nullable enable
        private static Dictionary<string, string?> GetNullableDict() => new Dictionary<string, string?>();
#nullable disable

        public void TakeSync(Func<IEnumerable<KeyValuePair<string, string>>> provider) { _ = provider(); }
        public void TakeAsync(Func<Task<IEnumerable<KeyValuePair<string, string>>>> provider) { _ = provider(); }

        public void Drive()
        {
            TakeSync(() => GetNullableDict());
            TakeSync(() => new Dictionary<string, string>());
            TakeSync(() => { return new Dictionary<string, string>(); });

            TakeAsync(async () => { await Task.Yield(); return GetNullableDict(); });
            TakeAsync(async () => { await Task.Yield(); return new Dictionary<string, string>(); });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            "func TakeSync(provider () -> IEnumerable[KeyValuePair[string, string?]])",
            hierarchySinkRendered,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "func TakeAsync(provider async () -> IEnumerable[KeyValuePair[string, string?]])",
            hierarchySinkRendered,
            StringComparison.Ordinal
        )
        Assert.DoesNotContain("Dictionary[string, string]()", hierarchySinkRendered, StringComparison.Ordinal)
        Assert.Contains("Dictionary[string, string?]()", hierarchySinkRendered, StringComparison.Ordinal)
        AssertBinds(hierarchySinkRendered)
    }

    @Fact
    func ReviewRound5Regressions_NestedLambdas_TupleHierarchyProjection_DelegateCtor_ImplicitDelegateConv_ObliviousLocalFlow_AndMethodGroupTopLevel() {
        // 1. Nested lambdas (`Take(() => () => value)` and block-bodied outer lambda):
        // inner lambda must resolve enclosing lambda's promoted return contract and return null without NRE.
        let nestedLambdaRendered = Render(`using System;

namespace Corpus.Issue6353NestedLambdaExec
{
    public static class Host
    {
        public static string Take(Func<Func<string>> cb)
        {
            var inner = cb();
            var r = inner();
            return r == null ? "nested-null-ok" : r;
        }

        public static string Run()
        {
            string value = null;
            var a = Take(() => () => value);
            var b = Take(() => { return () => value; });
            return a + ":" + b;
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("func Take(cb () -> () -> string?)", nestedLambdaRendered, StringComparison.Ordinal)
        Assert.DoesNotContain("value!!", nestedLambdaRendered, StringComparison.Ordinal)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            nestedLambdaRendered,
            "Console.WriteLine(Corpus.Issue6353NestedLambdaExec.Host.Run())",
            "nested-null-ok:nested-null-ok"
        )

        // 2. Tuple-wrapped hierarchy projection: `() => (GetDict(), 0)` into
        // `Func<(IEnumerable<KeyValuePair<string, string>>, int)>` must remap 0.1 -> 0.0.1.
        let tupleProjRendered = Render(`using System;
using System.Collections.Generic;

namespace Corpus.Issue6353TupleHierarchyProjection
{
    public class Host
    {
#nullable enable
        private static Dictionary<string, string?> GetDict() => new Dictionary<string, string?>();
#nullable disable

        public void Take(Func<(IEnumerable<KeyValuePair<string, string>>, int)> provider) { _ = provider(); }

        public void Drive()
        {
            Take(() => (GetDict(), 0));
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            "func Take(provider () -> (IEnumerable[KeyValuePair[string, string?]], int32))",
            tupleProjRendered,
            StringComparison.Ordinal
        )
        AssertBinds(tupleProjRendered)

        // 3. Explicit delegate creation `new Factory<string>(FixedNonNull)` combined with
        // a null-returning async lambda must unwrap the creation and report Unsupported.
        let delegateCtorDiags = TranslateDiagnostics(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353ExplicitDelegateCtor
{
    public delegate Task<T> Factory<T>();

    public class Host
    {
#nullable enable
        private static Task<string> FixedNonNull() => Task.FromResult("ok");
#nullable disable

        public void Run(Factory<string> cb) { _ = cb(); }

        public void Drive()
        {
            Run(new Factory<string>(FixedNonNull));
            Run(async () => { await Task.Yield(); return null; });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            delegateCtorDiags,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious delegate parameter 'cb'",
                StringComparison.Ordinal
            ) == true &&
                d.Message?.Contains("mixed caller/subscriber", StringComparison.Ordinal) == true
        )

        // 4. Enabled implicit conversion `Box -> Func<Task<string>>` combined with a null-returning
        // async lambda must classify the conversion operator's fixed return contract and report Unsupported.
        let implicitDelegateConvDiags = TranslateDiagnostics(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353ImplicitDelegateConv
{
#nullable enable
    public sealed class Box
    {
        public static implicit operator Func<Task<string>>(Box box) => () => Task.FromResult("ok");
    }
#nullable disable

    public class Host
    {
        public void Run(Func<Task<string>> cb) { _ = cb(); }

        public void Drive(Box box)
        {
            Run(box);
            Run(async () => { await Task.Yield(); return null; });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            implicitDelegateConvDiags,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious delegate parameter 'cb'",
                StringComparison.Ordinal
            ) == true &&
                d.Message?.Contains("mixed caller/subscriber", StringComparison.Ordinal) == true
        )

        // 5. Flow-aware oblivious local propagation + runtime execution:
        // `Func<string> source = () => null; Take(() => { string value = source(); return value; })`
        // must retain `value`'s nullable top level, promote `Take`, and return null without NRE.
        let localFlowExecRendered = Render(`using System;

namespace Corpus.Issue6353FlowLocalExec
{
    public static class Host
    {
        public static string Take(Func<string> cb)
        {
            var r = cb();
            return r == null ? "local-flow-null-ok" : r;
        }

        public static string Run()
        {
            Func<string> source = () => null;
            return Take(() =>
            {
                string value = source();
                return value;
            });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("func Take(cb () -> string?)", localFlowExecRendered, StringComparison.Ordinal)
        Assert.DoesNotContain("value!!", localFlowExecRendered, StringComparison.Ordinal)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            localFlowExecRendered,
            "Console.WriteLine(Corpus.Issue6353FlowLocalExec.Host.Run())",
            "local-flow-null-ok"
        )

        // 6. Method group `() => Get` from oblivious `string Get() => null` returns a non-null
        // delegate with nullable return (`Func<string?>`), NOT a nullable delegate (`Func<string?>?`),
        // so returning it into enabled `Func<Func<string?>>` must report 0 Unsupported and bind cleanly.
        let methodGroupTopLevelRendered = Render(`using System;

namespace Corpus.Issue6353MethodGroupTopLevel
{
    public static class Host
    {
        private static string Get() => null;

#nullable enable
        public static void Accept(Func<Func<string?>> factory) { _ = factory()(); }
#nullable disable

        public static void Drive()
        {
            Accept(() => Get);
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            "func Accept(factory () -> () -> string?)",
            methodGroupTopLevelRendered,
            StringComparison.Ordinal
        )
        AssertBinds(methodGroupTopLevelRendered)
    }

    @Fact
    func ReviewRound6Regressions_NestedDelegateArray_ConditionalConversion_InferredAndAsyncFactories_TupleSink_SuppressedConversion_DelegateProjection_AndEchoMethodGroup() {
        // 1. Nested delegate elements inside array/collection literals with mixed fixed non-null
        // and nullable callbacks must report Unsupported without promoting incompatible array contracts.
        let nestedArrayDiags = TranslateDiagnostics(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353NestedDelegateArray
{
    public class Host
    {
#nullable enable
        private static Task<string> FixedNonNull() => Task.FromResult("ok");
#nullable disable

        public void Run(Func<Task<string>>[] callbacks) { _ = callbacks; }

        public void Drive()
        {
            Run(new Func<Task<string>>[]
            {
                FixedNonNull,
                async () => { await Task.Yield(); return null; },
            });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            nestedArrayDiags,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "mixed fixed non-null and nullable delegate elements",
                StringComparison.Ordinal
            ) == true
        )

        // 2. Conditional expression `Run(flag ? boxA : boxB)` whose whole result undergoes an enabled
        // implicit `Box -> Func<Task<string>>` conversion must stay a leaf and report Unsupported.
        let condConvDiags = TranslateDiagnostics(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353ConditionalImplicitConv
{
#nullable enable
    public sealed class Box
    {
        public static implicit operator Func<Task<string>>(Box box) => () => Task.FromResult("ok");
    }
#nullable disable

    public class Host
    {
        public void Run(Func<Task<string>> cb) { _ = cb(); }

        public void Drive(bool flag, Box boxA, Box boxB)
        {
            Run(flag ? boxA : boxB);
            Run(async () => { await Task.Yield(); return null; });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            condConvDiags,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious delegate parameter 'cb'",
                StringComparison.Ordinal
            ) == true &&
                d.Message?.Contains("mixed caller/subscriber", StringComparison.Ordinal) == true
        )

        // 3. Inferred delegate local `var cb = () => value` and async factory `async Task<Func<string>> MakeAsync()`
        // returning `() => value` must preserve null without `value!!` (runtime execution check).
        let inferredAndAsyncRendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353InferredAndAsyncLambdaExec
{
    public static class Host
    {
        private static async Task<Func<string>> MakeAsync()
        {
            await Task.Yield();
            string value = null;
            return () => value;
        }

        public static string Run()
        {
            string value = null;
            var cb = () => value;
            var r1 = cb();
            var made = MakeAsync().GetAwaiter().GetResult();
            var r2 = made();
            return (r1 == null ? "local-ok" : r1) + ":" + (r2 == null ? "async-ok" : r2);
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.DoesNotContain("value!!", inferredAndAsyncRendered, StringComparison.Ordinal)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            inferredAndAsyncRendered,
            "Console.WriteLine(Corpus.Issue6353InferredAndAsyncLambdaExec.Host.Run())",
            "local-ok:async-ok"
        )

        // 4. Tuple-wrapped hierarchy sink projection: after one caller promotes
        // `Func<(IEnumerable<KeyValuePair<string, string>>, int)>`, another returning
        // `(new Dictionary<string, string>(), 0)` must promote `Dictionary[string, string?]()`.
        let tupleSinkRendered = Render(`using System;
using System.Collections.Generic;

namespace Corpus.Issue6353TupleHierarchySink
{
    public class Host
    {
#nullable enable
        private static Dictionary<string, string?> GetDict() => new Dictionary<string, string?>();
#nullable disable

        public void Take(Func<(IEnumerable<KeyValuePair<string, string>>, int)> provider) { _ = provider(); }

        public void Drive()
        {
            Take(() => (GetDict(), 0));
            Take(() => (new Dictionary<string, string>(), 0));
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("Dictionary[string, string?]()", tupleSinkRendered, StringComparison.Ordinal)
        Assert.DoesNotContain("Dictionary[string, string]()", tupleSinkRendered, StringComparison.Ordinal)
        AssertBinds(tupleSinkRendered)

        // 5. Suppressed operand feeding an enabled implicit conversion returning `Target?`:
        // `Take(() => source!)` must still promote `Take(Func<Target> cb)` to `() -> Target?`.
        let suppressedConvRendered = Render(`using System;

namespace Corpus.Issue6353SuppressedConversion
{
#nullable enable
    public sealed class Target { }
    public sealed class Source
    {
        public static implicit operator Target?(Source s) => null;
    }
#nullable disable

    public class Host
    {
        public void Take(Func<Target> cb) { _ = cb(); }

        public void Drive(Source source)
        {
            Take(() => source!);
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("func Take(cb () -> Target?)", suppressedConvRendered, StringComparison.Ordinal)
        AssertBinds(suppressedConvRendered)

        // 6. Stored enabled `Func<Dictionary<string, string?>>` flowing into oblivious
        // `Func<IEnumerable<KeyValuePair<string, string>>>` must project 0.1 -> 0.0.1.
        let storedDelegateProjRendered = Render(`using System;
using System.Collections.Generic;

namespace Corpus.Issue6353StoredDelegateProjection
{
    public class Host
    {
        public void Take(Func<IEnumerable<KeyValuePair<string, string>>> provider) { _ = provider(); }

#nullable enable
        public void Drive(Func<Dictionary<string, string?>> source)
        {
            Take(source);
            Take((Func<IEnumerable<KeyValuePair<string, string>>>)source);
        }
#nullable disable
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            "func Take(provider () -> IEnumerable[KeyValuePair[string, string?]])",
            storedDelegateProjRendered,
            StringComparison.Ordinal
        )
        AssertBinds(storedDelegateProjRendered)

        // 7. Enabled `string? Fixed(string value)` passed to oblivious `Run(Echo<string> cb)` where
        // `delegate T Echo<T>(T value)`: return is nullable, but input requires non-null `string`,
        // so translation must freeze and report Unsupported instead of promoting to `Echo<string?>`.
        let echoMethodGroupDiags = TranslateDiagnostics(`using System;

namespace Corpus.Issue6353EchoMethodGroupInput
{
    public delegate T Echo<T>(T value);

    public class Host
    {
#nullable enable
        public static string? Fixed(string value) => value.Length > 0 ? value : null;
#nullable disable

        public string Run(Echo<string> cb) => cb("ok");

        public void Drive()
        {
            _ = Run(Fixed);
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            echoMethodGroupDiags,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious delegate parameter 'cb'",
                StringComparison.Ordinal
            ) == true &&
                d.Message?.Contains("requires a non-null parameter", StringComparison.Ordinal) == true
        )
    }

    @Fact
    func ReviewRound7Regressions_ContainerElementLambdaSink_SingletonContainerCallers_AndPackageFilterDiagnostics() {
        // 1. Execution regression: lambdas inside array and list initializers must resolve
        // their containing element's finalized delegate contract so `() => value` does not
        // emit a throwing `value!!`.
        let containerLambdaRendered = Render(`using System;
using System.Collections.Generic;

namespace Corpus.Issue6353ContainerElementLambdaExec
{
    public class Host
    {
        private static string TakeArray(Func<string>[] callbacks)
        {
            var r = callbacks[0]();
            return r == null ? "arr-ok" : r;
        }

        private static string TakeList(List<Func<string>> callbacks)
        {
            var r = callbacks[0]();
            return r == null ? "list-ok" : r;
        }

        public static string Run()
        {
            string value = null;
            var r1 = TakeArray(new Func<string>[] { () => value });
            var r2 = TakeList(new List<Func<string>> { () => value });
            return r1 + ":" + r2;
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.DoesNotContain("value!!", containerLambdaRendered, StringComparison.Ordinal)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            containerLambdaRendered,
            "Console.WriteLine(Corpus.Issue6353ContainerElementLambdaExec.Host.Run())",
            "arr-ok:list-ok"
        )

        // 2a. Separate callers passing singleton arrays with a fixed `Task<string>` method group
        // and a null-returning async lambda must freeze the shared `Func<Task<string>>[]` sink
        // and report Unsupported.
        let singletonArrayDiags = TranslateDiagnostics(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353SingletonArrayCallers
{
    public class Host
    {
#nullable enable
        public static Task<string> FixedNonNull() => Task.FromResult("ok");
#nullable disable

        public void Run(Func<Task<string>>[] callbacks) { _ = callbacks; }

        public void CallFixed()
        {
            Run(new Func<Task<string>>[] { FixedNonNull });
        }

        public void CallNullable()
        {
            Run(new Func<Task<string>>[] { async () => { await Task.Yield(); return null; } });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(singletonArrayDiags, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)

        // 2b. Separate callers passing singleton list initializers with a fixed `Task<string>`
        // method group and a null-returning async lambda must likewise freeze and report Unsupported.
        let singletonListDiags = TranslateDiagnostics(`using System;
using System.Collections.Generic;
using System.Threading.Tasks;

namespace Corpus.Issue6353SingletonListCallers
{
    public class Host
    {
#nullable enable
        public static Task<string> FixedNonNull() => Task.FromResult("ok");
#nullable disable

        public void Run(List<Func<Task<string>>> callbacks) { _ = callbacks; }

        public void CallFixed()
        {
            Run(new List<Func<Task<string>>> { FixedNonNull });
        }

        public void CallNullable()
        {
            Run(new List<Func<Task<string>>> { async () => { await Task.Yield(); return null; } });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(singletonListDiags, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)

        // 3. Two-package file translated with `packageFilter`: a frozen callback conflict
        // confined to `Second` must NOT leak an `Unsupported` diagnostic into `First`,
        // and MUST still be reported when translating `Second`.
        let multiNamespaceSource = `using System;
using System.Threading.Tasks;

namespace First
{
    public class Clean
    {
        public int Value() => 42;
    }
}

namespace Second
{
    public class Conflicting
    {
#nullable enable
        public static Task<string> FixedNonNull() => Task.FromResult("ok");
#nullable disable

        public void Run(Func<Task<string>> cb) { _ = cb; }

        public void Drive()
        {
            Run(FixedNonNull);
            Run(async () => { await Task.Yield(); return null; });
        }
    }
}
`
        let multiProject = LoadProject(
            multiNamespaceSource,
            "Test6353PackageFilter",
            NullableContextOptions.Disable,
            nil
        )
        let multiDoc = Assert.Single(multiProject.Documents)

        let firstCtx = TranslationContext(multiProject.Compilation, multiDoc.SemanticModel, multiDoc.FilePath)
        let firstTranslator = CSharpToGSharpTranslator(packageFilter: "First", includeGlobalNamespace: true)
        let _ = firstTranslator.TranslateDocument(multiDoc, firstCtx)
        Assert.DoesNotContain(
            firstCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )

        let secondCtx = TranslationContext(multiProject.Compilation, multiDoc.SemanticModel, multiDoc.FilePath)
        let secondTranslator = CSharpToGSharpTranslator(packageFilter: "Second", includeGlobalNamespace: false)
        let _ = secondTranslator.TranslateDocument(multiDoc, secondCtx)
        Assert.Contains(
            secondCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
    }

    @Fact
    func ReviewRound8Regressions_InvariantStoredListContainer_EchoArrayLambdaParam_AndRepeatedAnonymousCreations() {
        // 1. Invariant stored container conflict: oblivious `Run(List<Func<string>> callbacks)`
        // receiving both a nullable-lambda list and a fixed enabled `List<Func<string>>` must
        // report `Unsupported` because `List` is invariant (even though `Func` is covariant).
        let invariantListDiags = TranslateDiagnostics(`using System;
using System.Collections.Generic;

namespace Corpus.Issue6353InvariantStoredList
{
    public class Host
    {
        public void Run(List<Func<string>> callbacks) { _ = callbacks; }

#nullable enable
        public void CallFixed(List<Func<string>> fixedList)
        {
            Run(fixedList);
        }
#nullable disable

        public void CallNullable()
        {
            Run(new List<Func<string>> { () => null });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(invariantListDiags, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)

        // 1b. External PE assembly fixed `List<Func<string>>` passed alongside a nullable-lambda list
        // must likewise freeze and report `Unsupported` because `List` is invariant.
        let extListSource = `#nullable enable
using System;
using System.Collections.Generic;

namespace ExtFixedList6353
{
    public static class Provider
    {
        public static List<Func<string>> GetFixed() => new List<Func<string>> { () => "ok" };
    }
}
`
        let consumerListSource = `using System;
using System.Collections.Generic;
using ExtFixedList6353;

namespace Corpus.Issue6353ExternalFixedList
{
    public class Host
    {
        public void Run(List<Func<string>> callbacks) { _ = callbacks; }

        public void Drive()
        {
            Run(Provider.GetFixed());
            Run(new List<Func<string>> { () => null });
        }
    }
}
`
        let extListProj = LoadProject(extListSource, "ExtFixedList6353", NullableContextOptions.Enable, nil)
        let extListRef = EmitPeReference(extListProj)
        let consumerListProj = LoadProject(
            consumerListSource,
            "ConsumerFixedList6353",
            NullableContextOptions.Disable,
            []MetadataReference{extListRef}
        )
        let consumerListDoc = Assert.Single(consumerListProj.Documents)
        let consumerListCtx = TranslationContext(
            consumerListProj.Compilation,
            consumerListDoc.SemanticModel,
            consumerListDoc.FilePath
        )
        let _ = CSharpToGSharpTranslator().TranslateDocument(consumerListDoc, consumerListCtx)
        Assert.Contains(
            consumerListCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )

        // 2. Container-element delegate input parameter propagation:
        // passing `new Echo<string>[] { value => null }` to `Run(Echo<string>[] callbacks)`
        // (and a second caller passing `new Echo<string>[] { value => value }`, plus `List<Echo<string>>`)
        // must promote the lambda parameters to `value string?` and bind cleanly.
        let echoContainerRendered = Render(`using System;
using System.Collections.Generic;

namespace Corpus.Issue6353EchoArrayLambdaParam
{
    public delegate T Echo<T>(T value);

    public class Host
    {
        public void RunArray(Echo<string>[] callbacks) { _ = callbacks[0]("ok"); }
        public void RunList(List<Echo<string>> callbacks) { _ = callbacks[0]("ok"); }

        public void Drive()
        {
            RunArray(new Echo<string>[] { value => null });
            RunArray(new Echo<string>[] { value => value });
            RunList(new List<Echo<string>> { value => null });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("func RunArray(callbacks []Echo[string?])", echoContainerRendered, StringComparison.Ordinal)
        Assert.Contains("func RunList(callbacks List[Echo[string?]])", echoContainerRendered, StringComparison.Ordinal)
        Assert.DoesNotContain("(value string) ->", echoContainerRendered, StringComparison.Ordinal)
        Assert.Contains("(value string?) ->", echoContainerRendered, StringComparison.Ordinal)
        AssertBinds(echoContainerRendered)

        // 3. Repeated identical anonymous creations stay cached across provisional and sealed
        // phases while converging to one finalized data class with promoted nested nullability.
        let repeatedAnonRendered = Render(`using System;
using System.Collections.Generic;

namespace Corpus.Issue6353RepeatedAnonymousCreations
{
    public class Host
    {
        public static object[] Build(List<string> items)
        {
            items.Add(null);
            return new[]
            {
                new { items = items },
                new { items = new List<string>() },
                new { items = new List<string>() },
                new { items = new List<string>() },
                new { items = new List<string>() },
            };
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("items List[string?]", repeatedAnonRendered, StringComparison.Ordinal)
        Assert.Equal(1, repeatedAnonRendered.Split("data class ").Length - 1)
        AssertBinds(repeatedAnonRendered)
    }

    @Fact
    func ReviewRound9Regressions_EfEntityInsideNullableEnableInObliviousProject_AndPartialMergeDiagnostics() {
        // 1. In a project defaulting to `NullableContextOptions.Disable`, an EF entity property
        // declared inside `#nullable enable` is `NotAnnotated`, yet the declaration emitter still
        // emits `Name string?`. An enabled downstream consumer reading `book.Name.Length` must
        // see that promoted contract and emit `book.Name!!` (and bind cleanly against the entity).
        let efDataSource = `using System.Collections.Generic;
using System.Linq;

namespace Microsoft.EntityFrameworkCore
{
    public abstract class DbContext { }
    public abstract class DbSet<TEntity> : IQueryable<TEntity> where TEntity : class
    {
        public abstract System.Type ElementType { get; }
        public abstract System.Linq.Expressions.Expression Expression { get; }
        public abstract IQueryProvider Provider { get; }
        public abstract IEnumerator<TEntity> GetEnumerator();
        System.Collections.IEnumerator System.Collections.IEnumerable.GetEnumerator() => GetEnumerator();
    }
}

namespace EfEnabledEntity6353
{
    using Microsoft.EntityFrameworkCore;

#nullable enable
    public class Book
    {
        public string Name { get; set; } = "";
    }
#nullable disable

    public class BooksDbContext : DbContext
    {
        public DbSet<Book> Books { get; set; }
    }
}
`
        let efConsumerSource = `#nullable enable
using System.Collections.Generic;
using System.Linq;
using EfEnabledEntity6353;

namespace EfEnabledConsumer6353
{
    public static class Reader
    {
        public static int ReadLen(Book book) => book.Name.Length;
        public static List<string> ReadNames(BooksDbContext db) => db.Books.Select(b => b.Name).ToList();
    }
}
`
        let efDataProj = LoadProject(efDataSource, "EfEnabledEntity6353", NullableContextOptions.Disable, nil)
        let efDataDoc = Assert.Single(efDataProj.Documents)
        let efDataCtx = TranslationContext(efDataProj.Compilation, efDataDoc.SemanticModel, efDataDoc.FilePath)
        let efDataGs = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(efDataDoc, efDataCtx))
        Assert.Contains("prop Name string?", efDataGs, StringComparison.Ordinal)

        let efDataRef = EmitPeReference(efDataProj)
        let efConsumerProj = LoadProject(
            efConsumerSource,
            "EfEnabledConsumer6353",
            NullableContextOptions.Enable,
            []MetadataReference{efDataRef}
        )
        let efConsumerDoc = Assert.Single(efConsumerProj.Documents)
        let efConsumerCtx = TranslationContext(
            efConsumerProj.Compilation,
            efConsumerDoc.SemanticModel,
            efConsumerDoc.FilePath,
            siblingCompilations: []CSharpCompilation{efDataProj.Compilation, efConsumerProj.Compilation}
        )
        let efConsumerGs = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(efConsumerDoc, efConsumerCtx)
        )
        Assert.Contains("book.Name!!.Length", efConsumerGs, StringComparison.Ordinal)
        Assert.Contains("func ReadNames(db BooksDbContext) List[string?]", efConsumerGs, StringComparison.Ordinal)

        // 2. Two-file partial class with `preservePartialParts: false`: a frozen callback conflict
        // in `Part2` must report `Unsupported` on `Part1` (which emits `Part2`'s merged members)
        // and must NOT report on the skipped secondary `Part2` unit.
        const part1 = `using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353PartialMergeDiags
{
    public partial class Host
    {
        public void Run(Func<Task<string>> cb) { _ = cb; }
    }
}
`
        const part2 = `using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353PartialMergeDiags
{
    public partial class Host
    {
#nullable enable
        public static Task<string> FixedNonNull() => Task.FromResult("ok");
#nullable disable

        public void Drive()
        {
            Run(FixedNonNull);
            Run(async () => { await Task.Yield(); return null; });
        }
    }
}
`
        let partialProject = CSharpProjectLoader.LoadInMemory(
            [](string, source string){("Host.Part1.cs", part1), ("Host.Part2.cs", part2)},
            CSharpProjectLoader.RuntimeReferences(),
            "Test6353PartialMergeDiags"
        )
        Assert.True(partialProject.BoundWithoutErrors)
        let part1Doc = partialProject.Documents[0]
        let part2Doc = partialProject.Documents[1]
        let translator = CSharpToGSharpTranslator(preservePartialParts: false)
        let part1Ctx = TranslationContext(partialProject.Compilation, part1Doc.SemanticModel, part1Doc.FilePath)
        let _ = translator.TranslateDocument(part1Doc, part1Ctx)
        let part2Ctx = TranslationContext(partialProject.Compilation, part2Doc.SemanticModel, part2Doc.FilePath)
        let _ = translator.TranslateDocument(part2Doc, part2Ctx)

        Assert.Contains(
            part1Ctx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        Assert.DoesNotContain(
            part2Ctx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
    }

    @Fact
    func NotNullIfNotNullMethodGroup_PassedToNonNullDelegateParameter_TranslatesAndBindsWithoutUnsupported() {
        let positiveSource = `using System;
using System.Diagnostics.CodeAnalysis;

namespace MapClrType6409
{
    public sealed class ReferenceResolver
    {
        [return: NotNullIfNotNull(nameof(hostType))]
        public Type? MapClrTypeToReferences(Type? hostType) => hostType;

        [return: NotNullIfNotNull(nameof(input))]
        public static string? ProjectText(string? input) => input;
    }

    public sealed class Binder
    {
        private readonly ReferenceResolver? resolver;

        public Binder(ReferenceResolver? resolver)
        {
            this.resolver = resolver;
        }

        private Func<Type, Type>? MapClrType => resolver == null ? null : resolver.MapClrTypeToReferences;

        public static Type SubstituteType(Type type, Func<Type, Type>? mapClrType) =>
            mapClrType != null ? mapClrType(type) : type;

        public static string Project(string value, Func<string, string> projector) => projector(value);

        public Type Run(ReferenceResolver r)
        {
            var mapped = SubstituteType(typeof(string), r.MapClrTypeToReferences);
            var text = Project("ok", ReferenceResolver.ProjectText);
            return text.Length > 0 && MapClrType != null ? MapClrType(mapped) : mapped;
        }
    }
}
`
        let rendered = Render(positiveSource, NullableContextOptions.Enable)
        AssertBinds(rendered)

        // Soundness negative control 1: delegate parameter is `Type?`, so
        // `[return: NotNullIfNotNull(nameof(hostType))]` does not guarantee a non-null return.
        let nullableInputDelegateSource = `using System;
using System.Diagnostics.CodeAnalysis;

namespace MapClrType6409Neg1
{
    public sealed class ReferenceResolver
    {
        [return: NotNullIfNotNull(nameof(hostType))]
        public Type? MapClrTypeToReferences(Type? hostType) => hostType;
    }

    public sealed class Consumer
    {
        public static Type Run(Func<Type?, Type> mapClrType) => mapClrType(null);
        public static Type Call(ReferenceResolver r) => Run(r.MapClrTypeToReferences);
    }
}
`
        let nullableInputDiags = TranslateDiagnostics(nullableInputDelegateSource, NullableContextOptions.Enable)
        Assert.Contains(nullableInputDiags, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)

        // Soundness negative control 2: method without `[return: NotNullIfNotNull]`
        // returning `Type?` still triggers Unsupported when passed to non-null `Func<Type, Type>`.
        let unattributedSource = `using System;

namespace MapClrType6409Neg2
{
    public sealed class ReferenceResolver
    {
        public Type? MapClrTypeToReferences(Type? hostType) => null;
    }

    public sealed class Consumer
    {
        public static Type Run(Func<Type, Type> mapClrType) => mapClrType(typeof(int));
        public static Type Call(ReferenceResolver r) => Run(r.MapClrTypeToReferences);
    }
}
`
        let unattributedDiags = TranslateDiagnostics(unattributedSource, NullableContextOptions.Enable)
        Assert.Contains(unattributedDiags, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)

        // Soundness negative control 3: `[AllowNull]` on a delegate's input parameter
        // permits null inputs despite a `NotAnnotated` type, so `[return: NotNullIfNotNull]`
        // cannot guarantee a non-null return (both same-compilation and upstream dependency).
        let allowNullDelegateSource = `using System;
using System.Diagnostics.CodeAnalysis;

namespace MapClrType6409Neg3
{
    public delegate R Project<R>([AllowNull] string input);

    public sealed class ReferenceResolver
    {
        [return: NotNullIfNotNull(nameof(input))]
        public static string? ProjectText(string? input) => input;
    }

    public sealed class Consumer
    {
        public static string Run(Project<string> projector) => projector(null);
        public static string Call() => Run(ReferenceResolver.ProjectText);
    }
}
`
        let allowNullDiags = TranslateDiagnostics(allowNullDelegateSource, NullableContextOptions.Enable)
        Assert.Contains(allowNullDiags, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)

        let upstreamAllowNullLib = `using System.Diagnostics.CodeAnalysis;

namespace MapClrType6409Upstream
{
    public delegate R Project<R>([AllowNull] string input);

    public sealed class UpstreamConsumer
    {
        public static string Run(Project<string> projector) => projector(null);
    }
}
`
        let downstreamAllowNullCaller = `using System.Diagnostics.CodeAnalysis;
using MapClrType6409Upstream;

namespace MapClrType6409Downstream
{
    public sealed class Caller
    {
        [return: NotNullIfNotNull(nameof(input))]
        public static string? ProjectText(string? input) => input;

        public static string Call() => UpstreamConsumer.Run(ProjectText);
    }
}
`
        let upstreamAllowNullProj = LoadProject(
            upstreamAllowNullLib,
            "MapClrType6409Upstream",
            NullableContextOptions.Enable,
            nil
        )
        let upstreamAllowNullRef = EmitPeReference(upstreamAllowNullProj)
        let downstreamAllowNullProj = LoadProject(
            downstreamAllowNullCaller,
            "MapClrType6409Downstream",
            NullableContextOptions.Enable,
            []MetadataReference{upstreamAllowNullRef}
        )
        let downstreamDoc = Assert.Single(downstreamAllowNullProj.Documents)
        let downstreamCtx = TranslationContext(
            downstreamAllowNullProj.Compilation,
            downstreamDoc.SemanticModel,
            downstreamDoc.FilePath,
            siblingCompilations: []CSharpCompilation{upstreamAllowNullProj.Compilation}
        )
        let _ = CSharpToGSharpTranslator().TranslateDocument(downstreamDoc, downstreamCtx)
        Assert.Contains(
            downstreamCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )

        // Soundness negative control 4: in a nullable-disabled project, a `#nullable enable`
        // method `Run(Func<string, string> cb) => cb(null)` still has `cb`'s input promoted
        // nullable by `PromoteDelegateParameterInvokedWithNull`, so passing a
        // `[return: NotNullIfNotNull]` method group must still report `Unsupported`.
        let mixedNullabilitySource = `#nullable enable
using System;
using System.Diagnostics.CodeAnalysis;

namespace MapClrType6409Neg4
{
    public sealed class ReferenceResolver
    {
        [return: NotNullIfNotNull(nameof(input))]
        public static string? Project(string? input) => input;
    }

    public sealed class Consumer
    {
        public static string Run(Func<string, string> cb) => cb(null);
        public static string Call() => Run(ReferenceResolver.Project);
    }
}
`
        let mixedNullabilityDiags = TranslateDiagnostics(mixedNullabilitySource, NullableContextOptions.Disable)
        Assert.Contains(
            mixedNullabilityDiags,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )

        // Soundness negative control 5: explicit delegate construction
        // `Run(new Func<string, string>(ReferenceResolver.Project))` must still climb
        // the `IDelegateCreationOperation` wrapper to inspect `Run`'s `cb` parameter.
        let explicitDelegateCtorSource = `#nullable enable
using System;
using System.Diagnostics.CodeAnalysis;

namespace MapClrType6409Neg5
{
    public sealed class ReferenceResolver
    {
        [return: NotNullIfNotNull(nameof(input))]
        public static string? Project(string? input) => input;
    }

    public sealed class Consumer
    {
        public static string Run(Func<string, string> cb) => cb(null);
        public static string Call() => Run(new Func<string, string>(ReferenceResolver.Project));
    }
}
`
        let explicitDelegateCtorDiags = TranslateDiagnostics(explicitDelegateCtorSource, NullableContextOptions.Disable)
        Assert.Contains(
            explicitDelegateCtorDiags,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )

        // Soundness negative control 6: cross-project nullable-disabled dependency declares
        // `cb` as `Func<string, string>` under `#nullable enable` and invokes `cb(s?.ToString())`
        // under `#nullable disable`; downstream `NotNullIfNotNull` method group must still
        // report `Unsupported`.
        let upstreamMixedDepLib = `using System;

namespace MapClrType6409MixedDep
{
    public sealed class UpstreamRunner
    {
#nullable enable
        public static string Run(Func<string, string> cb, object? s)
        {
#nullable disable
            return cb(s?.ToString());
#nullable enable
        }
#nullable disable
    }
}
`
        let downstreamMixedCaller = `using System.Diagnostics.CodeAnalysis;
using MapClrType6409MixedDep;

namespace MapClrType6409MixedCaller
{
    public sealed class Caller
    {
        [return: NotNullIfNotNull(nameof(input))]
        public static string? Project(string? input) => input;

        public static string Call(object? s) => UpstreamRunner.Run(Project, s);
    }
}
`
        let upstreamMixedDepProj = LoadProject(
            upstreamMixedDepLib,
            "MapClrType6409MixedDep",
            NullableContextOptions.Disable,
            nil
        )
        let upstreamMixedDepRef = EmitPeReference(upstreamMixedDepProj)
        let downstreamMixedCallerProj = LoadProject(
            downstreamMixedCaller,
            "MapClrType6409MixedCaller",
            NullableContextOptions.Enable,
            []MetadataReference{upstreamMixedDepRef}
        )
        let downstreamMixedDoc = Assert.Single(downstreamMixedCallerProj.Documents)
        let downstreamMixedCtx = TranslationContext(
            downstreamMixedCallerProj.Compilation,
            downstreamMixedDoc.SemanticModel,
            downstreamMixedDoc.FilePath,
            siblingCompilations: []CSharpCompilation{upstreamMixedDepProj.Compilation}
        )
        let _ = CSharpToGSharpTranslator().TranslateDocument(downstreamMixedDoc, downstreamMixedCtx)
        Assert.Contains(
            downstreamMixedCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
    }

    @Fact
    func NotNullIfNotNullMethodGroup_NamedArgsExplicitLocalAndArrayElementReceiver_EnforceSoundness() {
        // Finding 2 (PRRT_kwDOCzQNb87AS51F): reordered named arguments
        // `cb(arg2: null, arg1: "ok")` promote parameter ordinal 1 (`arg2`), NOT ordinal 0.
        let reorderedNamedArgSource = `#nullable enable
using System;
using System.Diagnostics.CodeAnalysis;

namespace MapClrType6409NamedArgs
{
    public sealed class ReferenceResolver
    {
        [return: NotNullIfNotNull(nameof(second))]
        public static string? TakeSecond(string first, string? second) => second;
    }

    public sealed class Consumer
    {
        public static string Run(Func<string, string, string> cb) => cb(arg2: null, arg1: "ok");
        public static string Call() => Run(ReferenceResolver.TakeSecond);
    }
}
`
        let reorderedDiags = TranslateDiagnostics(reorderedNamedArgSource, NullableContextOptions.Disable)
        Assert.Contains(reorderedDiags, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)

        // Finding 3 (PRRT_kwDOCzQNb87AS51H): explicitly typed local
        // `Func<string, string> cb = ReferenceResolver.Project; return Run(cb);`
        // must still be checked against `Run`'s promoted nullable input parameter.
        let explicitTypedLocalSource = `#nullable enable
using System;
using System.Diagnostics.CodeAnalysis;

namespace MapClrType6409ExplicitLocal
{
    public sealed class ReferenceResolver
    {
        [return: NotNullIfNotNull(nameof(input))]
        public static string? Project(string? input) => input;
    }

    public sealed class Consumer
    {
        public static string Run(Func<string, string> cb) => cb(null);
        public static string Call()
        {
            Func<string, string> cb = ReferenceResolver.Project;
            return Run(cb);
        }
    }
}
`
        let explicitLocalDiags = TranslateDiagnostics(explicitTypedLocalSource, NullableContextOptions.Disable)
        Assert.Contains(explicitLocalDiags, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)

        // Finding 4 (PRRT_kwDOCzQNb87AS51Q): reduced extension method group on an
        // array-element receiver `a[0].Echo` where an oblivious caller passes an array
        // containing `null` (promoting `a`'s element to `string?`).
        let arrayElementReceiverSource = `using System;
using System.Diagnostics.CodeAnalysis;

namespace MapClrType6409ArrayRecv
{
    public static class Ext
    {
#nullable enable
        [return: NotNullIfNotNull(nameof(self))]
        public static string? Echo(this string? self) => self;
#nullable disable
    }

    public sealed class Consumer
    {
#nullable enable
        public static string Run(Func<string> cb) => cb();
        public static string Use(string[] a) => Run(a[0].Echo);
#nullable disable
        public static string Trigger() => Use(new string[] { null });
    }
}
`
        let arrayRecvDiags = TranslateDiagnostics(arrayElementReceiverSource, NullableContextOptions.Disable)
        Assert.Contains(arrayRecvDiags, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)

        // Finding 5 (PRRT_kwDOCzQNb87ATbyU): storing a `[return: NotNullIfNotNull]`
        // method group into an array container must not discard nullable-return evidence
        // before passing an element into a promoted nullable-input sink.
        let arrayContainerCallbackSource = `#nullable enable
using System;
using System.Diagnostics.CodeAnalysis;

namespace MapClrType6409ArrayContainer
{
    public sealed class ReferenceResolver
    {
        [return: NotNullIfNotNull(nameof(input))]
        public static string? Project(string? input) => input;
    }

    public sealed class Consumer
    {
        public static string Run(Func<string, string> cb) => cb(null);
        public static string Call()
        {
            Func<string, string>[] callbacks = { ReferenceResolver.Project };
            return Run(callbacks[0]);
        }
    }
}
`
        let arrayContainerDiags = TranslateDiagnostics(arrayContainerCallbackSource, NullableContextOptions.Disable)
        Assert.Contains(arrayContainerDiags, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)
    }

    @Fact
    func NotNullIfNotNullDelegateLocal_UnsafeAsIdentityNonNullObliviousAndPromotedParam_CompileVerifyAndRun() {
        // Covers PRRT_kwDOCzQNb87ATbxv (non-null outer delegate parameter, no double wrap / GS0536),
        // PRRT_kwDOCzQNb87ATbx6 (oblivious attributed method promoted to nullable return),
        // PRRT_kwDOCzQNb87ATbyA (two-parameter delegate with promoted first parameter),
        // and PRRT_kwDOCzQNb87ATbyJ (ReferenceEquals identity preservation via Unsafe.As).
        let source = `using System;
using System.Diagnostics.CodeAnalysis;

namespace MapClrType6409Round5
{
    public sealed class Helpers
    {
        [return: NotNullIfNotNull(nameof(s))]
        public static string ObliviousProject(string s) => s == null ? null : s;

#nullable enable
        [return: NotNullIfNotNull(nameof(input))]
        public static string? EnabledProject(string? input) => input;

        [return: NotNullIfNotNull(nameof(second))]
        public static string? TakeSecond(string? first, string? second) => second;

        public static string UseNonNull(Func<string, string> cb) => cb("nonnull");
        public static bool SameIdentity(Func<string, string> a, Func<string, string> b) => ReferenceEquals(a, b);
        public static string RunTwo(Func<string, string, string> cb) => cb(null, "second");

        public static string Execute()
        {
            var cbEnabled = EnabledProject;
            var cbOblivious = ObliviousProject;
            var cbTwo = TakeSecond;
            var a = UseNonNull(cbEnabled);
            var b = UseNonNull(cbOblivious);
            var same = SameIdentity(cbEnabled, cbEnabled);
            var two = RunTwo(cbTwo);
            return a + "|" + b + "|" + same + "|" + two;
        }
#nullable disable
    }
}
`
        let rendered = Render(source, NullableContextOptions.Disable)
        Assert.True(
            rendered.Contains("Unsafe.As[(string) -> string](cbEnabled", StringComparison.Ordinal) && rendered.Contains(
                "Unsafe.As[(string) -> string](cbOblivious",
                StringComparison.Ordinal
            ) &&
                rendered.Contains("Unsafe.As[(string?, string) -> string](cbTwo", StringComparison.Ordinal),
            "Unexpected rendered output:\n" + rendered
        )
        // Also verify NullableContextOptions.Enable non-null outer delegate parameter
        // emits bare `Unsafe.As[(string) -> string](cb)` with zero `!!` and zero `GS0536`.
        let enabledNonNullSource = `using System;
using System.Diagnostics.CodeAnalysis;

namespace MapClrType6409EnabledNonNull
{
    public sealed class Helpers
    {
        [return: NotNullIfNotNull(nameof(input))]
        public static string? Project(string? input) => input;

        public static string Use(Func<string, string> cb) => cb("ok");
        public static bool Same(Func<string, string> a, Func<string, string> b) => ReferenceEquals(a, b);

        public static string Run()
        {
            var cb = Project;
            return Use(cb) + "|" + Same(cb, cb);
        }
    }
}
`
        let enabledRendered = Render(enabledNonNullSource, NullableContextOptions.Enable)
        Assert.Contains("Unsafe.As[(string) -> string](cb!!)", enabledRendered, StringComparison.Ordinal)
        Assert.DoesNotContain("Unsafe.As[(string) -> string](Unsafe.As", enabledRendered, StringComparison.Ordinal)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            enabledRendered,
            "Console.WriteLine(Helpers.Run())",
            "ok|True",
            rejectRedundantAssertions: true
        )
        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6415-r5", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let gsPath = Path.Combine(workDir, "Round5.gs")
            let dllPath = Path.Combine(workDir, "Round5.dll")
            let appSource = rendered +
                Environment.NewLine +
                "Console.WriteLine(Helpers.Execute())" +
                Environment.NewLine
            File.WriteAllText(gsPath, appSource)
            let compile = ProcessRunner.Run(
                "dotnet",
                []string{
                    LiteralConstructionRuntimeParity.FindCompiler(),
                    "/target:exe",
                    "/targetframework:net10.0",
                    "/assemblyname:Round5",
                    "/out:" + dllPath,
                    gsPath
                },
                timeout: TimeSpan.FromSeconds(30)
            )
            Assert.False(compile.TimedOut, compile.Output)
            Assert.True(
                compile.ExitCode == 0 && !compile.Output.Contains("GS0536", StringComparison.Ordinal),
                "gsc must compile with 0 errors and 0 GS0536 warnings. Output:\n" +
                    compile.Output +
                    "\nPrinted:\n" +
                    appSource
            )
            let verified = IlVerifyRunner().Verify(dllPath)
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            Assert.Equal(
                "nonnull|nonnull|True|second",
                System
                    .Text
                    .Encoding
                    .UTF8
                    .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{dllPath}, appSource))
                    .Trim()
            )
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func NotNullIfNotNullDelegateLocal_ParenthesizedVarianceAndMissingUnsafe_HandledSoundly() {
        // Covers PRRT_kwDOCzQNb87AUgSj (parenthesized local `Use((cb))`),
        // PRRT_kwDOCzQNb87AUgS7 (covariant return `Func<string, string?> -> Func<string, object>`
        // and contravariant input `Func<object?, string?> -> Func<string, string>`),
        // and PRRT_kwDOCzQNb87AUgTH (missing `System.Runtime.CompilerServices.Unsafe` reports `Unsupported`).
        let source = `using System;
using System.Diagnostics.CodeAnalysis;

namespace MapClrType6409Round6
{
    public sealed class Helpers
    {
#nullable enable
        [return: NotNullIfNotNull(nameof(input))]
        public static string? Project(string? input) => input;

        [return: NotNullIfNotNull(nameof(input))]
        public static string? ProjectObj(object? input) => input?.ToString();

        public static string Use(Func<string, string> cb) => cb("paren");
        public static object UseCovariant(Func<string, object> cb) => cb("cov");
        public static string UseContravariant(Func<string, string> cb) => cb("contra");
        public static object UseBoth(Func<string, object> cb) => cb("both");

        public static string Execute()
        {
            var cb = Project;
            var cbObj = ProjectObj;
            return Use((cb)) + "|" + UseCovariant(cb) + "|" + UseContravariant(cbObj) + "|" + UseBoth((cbObj));
        }
#nullable disable
    }
}
`
        let rendered = Render(source, NullableContextOptions.Disable)
        Assert.True(
            rendered.Contains("Unsafe.As[(string) -> string]((cb)", StringComparison.Ordinal) && rendered.Contains(
                "Unsafe.As[(string) -> object](cb",
                StringComparison.Ordinal
            ) &&
                rendered.Contains("Unsafe.As[(string) -> string](cbObj", StringComparison.Ordinal) && rendered.Contains(
                "Unsafe.As[(string) -> object]((cbObj)",
                StringComparison.Ordinal
            ),
            "Unexpected rendered output:\n" + rendered
        )
        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6415-r6", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let gsPath = Path.Combine(workDir, "Round6.gs")
            let dllPath = Path.Combine(workDir, "Round6.dll")
            let appSource = rendered +
                Environment.NewLine +
                "Console.WriteLine(Helpers.Execute())" +
                Environment.NewLine
            File.WriteAllText(gsPath, appSource)
            let compile = ProcessRunner.Run(
                "dotnet",
                []string{
                    LiteralConstructionRuntimeParity.FindCompiler(),
                    "/target:exe",
                    "/targetframework:net10.0",
                    "/assemblyname:Round6",
                    "/out:" + dllPath,
                    gsPath
                },
                timeout: TimeSpan.FromSeconds(30)
            )
            Assert.False(compile.TimedOut, compile.Output)
            Assert.True(
                compile.ExitCode == 0 && !compile.Output.Contains("GS0536", StringComparison.Ordinal),
                "gsc must compile with 0 errors and 0 GS0536 warnings. Output:\n" +
                    compile.Output +
                    "\nPrinted:\n" +
                    appSource
            )
            let verified = IlVerifyRunner().Verify(dllPath)
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            Assert.Equal(
                "paren|cov|contra|both",
                System
                    .Text
                    .Encoding
                    .UTF8
                    .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{dllPath}, appSource))
                    .Trim()
            )
        } finally {
            Directory.Delete(workDir, recursive: true)
        }

        // Negative control (PRRT_kwDOCzQNb87AUgTH): compilation without
        // `System.Runtime.CompilerServices.Unsafe` must report `Unsupported` instead of
        // silently omitting the required delegate-return narrowing bridge.
        let noUnsafeSource = `namespace System
{
    public class Object { }
    public abstract class ValueType : Object { }
    public struct Void { }
    public struct IntPtr { }
    public sealed class String { }
    public abstract class Delegate { }
    public abstract class MulticastDelegate : Delegate { }
    public abstract class Attribute { }
    public delegate TResult Func<in T, out TResult>(T arg);
}

namespace System.Diagnostics.CodeAnalysis
{
    public sealed class NotNullIfNotNullAttribute : System.Attribute
    {
        public NotNullIfNotNullAttribute(string parameterName) { }
    }
}

namespace NoUnsafe6415
{
    using System;
    using System.Diagnostics.CodeAnalysis;

    public sealed class Helpers
    {
#nullable enable
        [return: NotNullIfNotNull(nameof(input))]
        public static string? Project(string? input) => input;

        public static string Use(Func<string, string> cb) => cb("ok");

        public static string Call()
        {
            var cb = Project;
            return Use(cb);
        }
#nullable disable
    }
}
`
        for nullableMode in[]NullableContextOptions{NullableContextOptions.Disable, NullableContextOptions.Enable} {
            let tree = CSharpSyntaxTree.ParseText(noUnsafeSource, path: "NoUnsafe.cs")
            let comp = CSharpCompilation.Create(
                "NoUnsafe6415",
                []SyntaxTree{tree},
                []MetadataReference{},
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, nullableContextOptions: nullableMode)
            )
            Assert.Null(comp.GetTypeByMetadataName("System.Runtime.CompilerServices.Unsafe"))
            Assert.DoesNotContain(comp.GetDiagnostics(), (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            let doc = LoadedDocument("NoUnsafe.cs", tree, comp.GetSemanticModel(tree))
            let ctx = TranslationContext(comp, doc.SemanticModel, doc.FilePath)
            let _ = CSharpToGSharpTranslator().TranslateDocument(doc, ctx)
            Assert.Contains(ctx.Diagnostics, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)
        }
    }

    @Fact
    func NotNullIfNotNullDelegateLocal_ExpressionTreeAndFactoryCall_ReportUnsupported() {
        // Negative control 1 (PRRT_kwDOCzQNb87AWm0c): rewriting a captured
        // `NotNullIfNotNull` local via `Unsafe.As` inside an expression tree
        // changes the observable expression-tree structure and must report
        // `Unsupported` instead of emitting `Unsafe.As`.
        let exprTreeSource = `using System;
using System.Diagnostics.CodeAnalysis;
using System.Linq.Expressions;

namespace MapClrType6409ExprTree
{
    public sealed class Helpers
    {
#nullable enable
        [return: NotNullIfNotNull(nameof(input))]
        public static string? Project(string? input) => input;

        public static string Use(Func<string, string> cb) => cb("ok");

        public static Expression<Func<string>> Build()
        {
            var cb = Project;
            return () => Use(cb);
        }
#nullable disable
    }
}
`
        for nullableMode in[]NullableContextOptions{NullableContextOptions.Disable, NullableContextOptions.Enable} {
            let exprProject = LoadProject(exprTreeSource, "ExprTree6409", nullableMode, nil)
            let exprDoc = Assert.Single(exprProject.Documents)
            let exprCtx = TranslationContext(exprProject.Compilation, exprDoc.SemanticModel, exprDoc.FilePath)
            let exprUnit = CSharpToGSharpTranslator().TranslateDocument(exprDoc, exprCtx)
            Assert.Contains(
                exprCtx.Diagnostics,
                (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
            )
            let exprRendered = GSharpPrinter.Print(exprUnit)
            Assert.DoesNotContain("Unsafe.As", exprRendered, StringComparison.Ordinal)
        }

        // Negative control 2 (PRRT_kwDOCzQNb87AWm0v): a delegate-returning factory
        // method `Make() => Project` passed to `Run(Make())` where `Run` invokes
        // `cb(null)` must retain nullable-return evidence and report `Unsupported`.
        let factoryCallSource = `using System;
using System.Diagnostics.CodeAnalysis;

namespace MapClrType6409Factory
{
    public sealed class ReferenceResolver
    {
#nullable enable
        [return: NotNullIfNotNull(nameof(input))]
        public static string? Project(string? input) => input;
#nullable disable
    }

    public sealed class Consumer
    {
#nullable enable
        public static Func<string, string> Make() => ReferenceResolver.Project;
        public static string Run(Func<string, string> cb) => cb(null);
        public static string Call() => Run(Make());
#nullable disable
    }
}
`
        let factoryDiags = TranslateDiagnostics(factoryCallSource, NullableContextOptions.Disable)
        Assert.Contains(factoryDiags, (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported)

        // Also cover an oblivious factory returning the attributed method group to
        // a `#nullable enable` callee that invokes its callback with `null`.
        let obliviousFactoryCallSource = `using System;
using System.Diagnostics.CodeAnalysis;

namespace MapClrType6409ObliviousFactory
{
    public sealed class ReferenceResolver
    {
#nullable enable
        [return: NotNullIfNotNull(nameof(input))]
        public static string? Project(string? input) => input;
#nullable disable
    }

    public sealed class Consumer
    {
        public static Func<string, string> Make() => ReferenceResolver.Project;
#nullable enable
        public static string Run(Func<string, string> cb) => cb(null);
#nullable disable
        public static string Call() => Run(Make());
    }
}
`
        let obliviousFactoryDiags = TranslateDiagnostics(obliviousFactoryCallSource, NullableContextOptions.Disable)
        Assert.Contains(
            obliviousFactoryDiags,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
    }

    @Fact
    func ReadOnlyNotNullIfNotNullMethodGroupLocal_PassedToUpstreamNonNullDelegateParameter_TranslatesWithoutUnsupported() {
        let coreSource = `using System;
using System.Diagnostics.CodeAnalysis;

namespace Core6415
{
    public sealed class ReferenceResolver
    {
        [return: NotNullIfNotNull(nameof(hostType))]
        public Type? MapClrTypeToReferences(Type? hostType) => hostType;

        public Type? NullableProjector(Type? hostType) => null;
    }

    public sealed class InterfaceSymbol
    {
        public static Type Construct(Type input, Func<Type, Type>? mapClrType = null) =>
            mapClrType != null ? mapClrType(input) : input;

        public static Type ConstructNullableInput(Type? input, Func<Type?, Type> mapClrType) =>
            mapClrType(input);
    }
}
`
        let testSource = `using System;
using Core6415;

namespace CoreTests6415
{
    public sealed class SubstitutionTests
    {
        public Type Run(ReferenceResolver resolver)
        {
            var mapClrType = resolver.MapClrTypeToReferences;
            return InterfaceSymbol.Construct(typeof(int), mapClrType);
        }
    }
}
`
        let coreProject = LoadProject(coreSource, "Core6415", NullableContextOptions.Enable, nil)
        let coreDoc = Assert.Single(coreProject.Documents)
        let coreCtx = TranslationContext(coreProject.Compilation, coreDoc.SemanticModel, coreDoc.FilePath)
        let coreUnit = CSharpToGSharpTranslator().TranslateDocument(coreDoc, coreCtx)
        Assert.DoesNotContain(
            coreCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        let corePrinted = GSharpPrinter.Print(coreUnit)
        let coreRef = EmitPeReference(coreProject)
        let testProject = LoadProject(
            testSource,
            "CoreTests6415",
            NullableContextOptions.Disable,
            []MetadataReference{coreRef}
        )
        let testDoc = Assert.Single(testProject.Documents)
        let testCtx = TranslationContext(
            testProject.Compilation,
            testDoc.SemanticModel,
            testDoc.FilePath,
            siblingCompilations: []CSharpCompilation{coreProject.Compilation}
        )
        let testUnit = CSharpToGSharpTranslator().TranslateDocument(testDoc, testCtx)
        Assert.DoesNotContain(
            testCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        let testPrinted = GSharpPrinter.Print(testUnit)
        Assert.Contains("Unsafe.As[(Type) -> Type](mapClrType)", testPrinted, StringComparison.Ordinal)
        let _ = TranslationTestValidation.AssertBinds(corePrinted, testPrinted)
        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6415-e2e", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let coreGs = Path.Combine(workDir, "Core6415.gs")
            let coreDll = Path.Combine(workDir, "Core6415.dll")
            let testGs = Path.Combine(workDir, "CoreTests6415.gs")
            let testDll = Path.Combine(workDir, "CoreTests6415.dll")
            File.WriteAllText(coreGs, corePrinted)
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    LiteralConstructionRuntimeParity.FindCompiler(),
                    "/target:library",
                    "/targetframework:net10.0",
                    "/assemblyname:Core6415",
                    "/out:" + coreDll,
                    coreGs
                },
                corePrinted
            )
            let coreVerified = IlVerifyRunner().Verify(coreDll)
            Assert.True(coreVerified.Status == IlVerifyStatus.Passed, coreVerified.Output)
            Assert.Empty(coreVerified.Errors)

            let appSource = testPrinted +
                Environment.NewLine +
                "Console.WriteLine(SubstitutionTests().Run(ReferenceResolver()).Name)" +
                Environment.NewLine
            File.WriteAllText(testGs, appSource)
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    LiteralConstructionRuntimeParity.FindCompiler(),
                    "/target:exe",
                    "/targetframework:net10.0",
                    "/assemblyname:CoreTests6415",
                    "/reference:" + coreDll,
                    "/out:" + testDll,
                    testGs
                },
                appSource
            )
            let testVerified = IlVerifyRunner().Verify(testDll)
            Assert.True(testVerified.Status == IlVerifyStatus.Passed, testVerified.Output)
            Assert.Empty(testVerified.Errors)
            Assert.Equal(
                "Int32",
                System
                    .Text
                    .Encoding
                    .UTF8
                    .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{testDll}, appSource))
                    .Trim()
            )
        } finally {
            Directory.Delete(workDir, recursive: true)
        }

        // Negative control 1: reassigned local cannot rely on its initial method group.
        let reassignedSource = `using System;
using Core6415;

namespace CoreTests6415Neg1
{
    public sealed class SubstitutionTests
    {
        public Type Run(ReferenceResolver resolver, bool flag)
        {
            var mapClrType = resolver.MapClrTypeToReferences;
            if (flag)
            {
                mapClrType = resolver.NullableProjector;
            }
            return InterfaceSymbol.Construct(typeof(int), mapClrType);
        }
    }
}
`
        let reassignedProject = LoadProject(
            reassignedSource,
            "CoreTests6415Neg1",
            NullableContextOptions.Disable,
            []MetadataReference{coreRef}
        )
        let reassignedDoc = Assert.Single(reassignedProject.Documents)
        let reassignedCtx = TranslationContext(
            reassignedProject.Compilation,
            reassignedDoc.SemanticModel,
            reassignedDoc.FilePath,
            siblingCompilations: []CSharpCompilation{coreProject.Compilation}
        )
        let _ = CSharpToGSharpTranslator().TranslateDocument(reassignedDoc, reassignedCtx)
        Assert.Contains(
            reassignedCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )

        // Negative control 2: upstream delegate parameter takes `Type?`, so
        // `[return: NotNullIfNotNull]` is NOT satisfied.
        let nullableInputSource = `using System;
using Core6415;

namespace CoreTests6415Neg2
{
    public sealed class SubstitutionTests
    {
        public Type Run(ReferenceResolver resolver)
        {
            var mapClrType = resolver.MapClrTypeToReferences;
            return InterfaceSymbol.ConstructNullableInput(null, mapClrType);
        }
    }
}
`
        let nullableInputProject = LoadProject(
            nullableInputSource,
            "CoreTests6415Neg2",
            NullableContextOptions.Disable,
            []MetadataReference{coreRef}
        )
        let nullableInputDoc = Assert.Single(nullableInputProject.Documents)
        let nullableInputCtx = TranslationContext(
            nullableInputProject.Compilation,
            nullableInputDoc.SemanticModel,
            nullableInputDoc.FilePath,
            siblingCompilations: []CSharpCompilation{coreProject.Compilation}
        )
        let _ = CSharpToGSharpTranslator().TranslateDocument(nullableInputDoc, nullableInputCtx)
        Assert.Contains(
            nullableInputCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )

        // Negative control 3: deconstruction assignment replaces the local, so the
        // initializer's `[return: NotNullIfNotNull]` contract must not be trusted.
        let deconstructionSource = `using System;
using Core6415;

namespace CoreTests6415Neg3
{
    public sealed class SubstitutionTests
    {
        public Type Run(ReferenceResolver resolver)
        {
            var mapClrType = resolver.MapClrTypeToReferences;
            (mapClrType, _) = (resolver.NullableProjector, 0);
            return InterfaceSymbol.Construct(typeof(int), mapClrType);
        }
    }
}
`
        let deconstructionProject = LoadProject(
            deconstructionSource,
            "CoreTests6415Neg3",
            NullableContextOptions.Disable,
            []MetadataReference{coreRef}
        )
        let deconstructionDoc = Assert.Single(deconstructionProject.Documents)
        let deconstructionCtx = TranslationContext(
            deconstructionProject.Compilation,
            deconstructionDoc.SemanticModel,
            deconstructionDoc.FilePath,
            siblingCompilations: []CSharpCompilation{coreProject.Compilation}
        )
        let _ = CSharpToGSharpTranslator().TranslateDocument(deconstructionDoc, deconstructionCtx)
        Assert.Contains(
            deconstructionCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )

        // Negative control 4: writable `ref` alias can replace the local, so the
        // initializer's `[return: NotNullIfNotNull]` contract must not be trusted.
        let refAliasSource = `using System;
using Core6415;

namespace CoreTests6415Neg4
{
    public sealed class SubstitutionTests
    {
        public Type Run(ReferenceResolver resolver)
        {
            var mapClrType = resolver.MapClrTypeToReferences;
            ref var alias = ref mapClrType;
            alias = resolver.NullableProjector;
            return InterfaceSymbol.Construct(typeof(int), mapClrType);
        }
    }
}
`
        let refAliasProject = LoadProject(
            refAliasSource,
            "CoreTests6415Neg4",
            NullableContextOptions.Disable,
            []MetadataReference{coreRef}
        )
        let refAliasDoc = Assert.Single(refAliasProject.Documents)
        let refAliasCtx = TranslationContext(
            refAliasProject.Compilation,
            refAliasDoc.SemanticModel,
            refAliasDoc.FilePath,
            siblingCompilations: []CSharpCompilation{coreProject.Compilation}
        )
        let _ = CSharpToGSharpTranslator().TranslateDocument(refAliasDoc, refAliasCtx)
        Assert.Contains(
            refAliasCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
    }

    @Fact
    func YieldBreakNullGuard_NarrowsObliviousEfPropertyAcrossClosureInImplicitArray() {
        let dataSource = `using System.Collections.Generic;
using System.Linq;

namespace Microsoft.EntityFrameworkCore
{
    public abstract class DbContext { }
    public abstract class DbSet<TEntity> : IQueryable<TEntity> where TEntity : class
    {
        public abstract System.Type ElementType { get; }
        public abstract System.Linq.Expressions.Expression Expression { get; }
        public abstract IQueryProvider Provider { get; }
        public abstract IEnumerator<TEntity> GetEnumerator();
        System.Collections.IEnumerator System.Collections.IEnumerable.GetEnumerator() => GetEnumerator();
    }
}

namespace OahuData6410
{
    using Microsoft.EntityFrameworkCore;

    public class Conversion
    {
        public string DownloadFileName { get; set; }
    }

    public class Book
    {
        public Conversion Conversion { get; set; }
    }

    public class BooksDbContext : DbContext
    {
        public DbSet<Book> Books { get; set; }
        public DbSet<Conversion> Conversions { get; set; }
    }
}
`
        let cliSource = `#nullable enable
using System;
using System.Collections.Generic;
using OahuData6410;

namespace OahuCliApp6410
{
    public sealed class AudibleJobExecutor
    {
        private static int Consume(IEnumerable<Conversion> selectedConversions)
        {
            int count = 0;
            foreach (var c in selectedConversions)
            {
                if (c != null)
                {
                    count++;
                }
            }
            return count;
        }

        public IEnumerable<int> Execute(Book book)
        {
            var conversion = book.Conversion;
            if (conversion is null)
            {
                yield return -1;
                yield break;
            }

            Func<int> run = () => Consume(new[] { conversion });
            yield return run();
        }
    }
}
`
        let dataProject = LoadProject(dataSource, "OahuData6410", NullableContextOptions.Disable, nil)
        let dataRef = EmitPeReference(dataProject)
        let cliProject = LoadProject(
            cliSource,
            "OahuCliApp6410",
            NullableContextOptions.Enable,
            []MetadataReference{dataRef}
        )
        let cliDoc = Assert.Single(cliProject.Documents)
        let cliCtx = TranslationContext(
            cliProject.Compilation,
            cliDoc.SemanticModel,
            cliDoc.FilePath,
            siblingCompilations: []CSharpCompilation{dataProject.Compilation}
        )
        let cliUnit = CSharpToGSharpTranslator().TranslateDocument(cliDoc, cliCtx)
        Assert.DoesNotContain(
            cliCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        let printed = GSharpPrinter.Print(cliUnit)
        Assert.DoesNotContain("[]Conversion?", printed, StringComparison.Ordinal)
        Assert.Contains("[]Conversion{", printed.Replace(" ", ""), StringComparison.Ordinal)
    }

    @Fact
    func ReceiverBoundGenericTupleElementSlot_ProvesNonNullForNullableDelegateResult() {
        let source = `using System;
using System.Collections.Generic;

namespace TupleReceiverSlot6415
{
    public sealed class Binder
    {
        public static int Resolve(Func<int, Type?> projectType)
        {
            var matches = new List<(int Id, (Type[] Parameters, Type Return) Signature)>();
            var returnType = projectType(0);
            if (returnType == null)
            {
                return 0;
            }
            var parameters = new Type[0];
            matches.Add((1, (parameters, returnType)));
            return matches.Count;
        }
    }
}
`
        let rendered = Render(source, NullableContextOptions.Enable)
        AssertBinds(rendered)
    }

    shared {
        private func EmitPeReference(project LoadedCSharpProject) MetadataReference {
            let peStream = MemoryStream()
            let emitResult = project.Compilation.Emit(peStream)
            Assert.True(
                emitResult.Success,
                "PE emit must succeed: " + string.Join(Environment.NewLine, emitResult.Diagnostics)
            )
            return MetadataReference.CreateFromImage(peStream.ToArray())
        }

        private func TranslateDiagnostics(source string, nullable NullableContextOptions) IReadOnlyList[
            TranslationDiagnostic
        ] {
            let project = LoadProject(source, "Test6353Diag", nullable, nil)
            let document = Assert.Single(project.Documents)
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            let _ = CSharpToGSharpTranslator().TranslateDocument(document, context)
            return context.Diagnostics
        }

        private func AssertBinds(rendered string) {
            let result = TranslationTestValidation.AssertBinds(rendered)!!
            Assert.True(
                result.Success,
                "Translated G# must bind cleanly. Errors:\n" + string.Join("\n", result.Errors) +
                    "\n\nPrinted:\n" +
                    rendered
            )
        }

        private func LoadProject(
            source string,
            assemblyName string,
            nullable NullableContextOptions,
            extraReferences IReadOnlyList[MetadataReference]?
        ) LoadedCSharpProject {
            let references IReadOnlyList[MetadataReference] = if extraReferences == nil {
                CSharpProjectLoader.RuntimeReferences()
            } else {
                cast[IReadOnlyList[MetadataReference]](
                    CSharpProjectLoader.RuntimeReferences().Concat(extraReferences).ToList()
                )
            }
            let baseProject = CSharpProjectLoader.LoadInMemory(
                [](string, source string){(assemblyName + ".cs", source)},
                references,
                assemblyName
            )
            let project = if nullable == NullableContextOptions.Disable {
                baseProject
            } else {
                let enabledComp = baseProject.Compilation.WithOptions(
                    baseProject.Compilation.Options.WithNullableContextOptions(nullable)
                )
                let doc = Assert.Single(baseProject.Documents)
                let tree = doc.SyntaxTree
                LoadedCSharpProject(
                    enabledComp,
                    []LoadedDocument{LoadedDocument(doc.FilePath, tree, enabledComp.GetSemanticModel(tree))},
                    enabledComp.GetDiagnostics()
                )
            }
            Assert.True(
                project.BoundWithoutErrors,
                "$assemblyName should bind with no C# errors: " + string.Join(
                    Environment.NewLine,
                    project.ErrorDiagnostics
                )
            )
            return project
        }

        private func Render(source string, nullable NullableContextOptions) string {
            let project = LoadProject(source, "Test6353", nullable, nil)
            let document = Assert.Single(project.Documents)
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            let unit = CSharpToGSharpTranslator().TranslateDocument(document, context)
            Assert.DoesNotContain(
                context.Diagnostics,
                (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
            )
            return GSharpPrinter.Print(unit)
        }
    }
}
