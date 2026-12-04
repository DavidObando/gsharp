// <copyright file="Issue6351NightlyInnerNullabilityTranslationTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import GSharp.Core.Tests
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import Xunit

/// Regressions from #6351 (`code-exploder`), #6352 (`gsharp-csharp`), and #6353 (`oahu`):
/// array element nullability widening, local array-creation promotion, invariant generic
/// argument preservation, EF Core collection `ThenInclude` navigation assertions, oblivious
/// `Func<..., Task<T>>` parameters and events, `Task.FromResult(FirstOrDefault)`, and
/// cross-project oblivious sibling container flow.
open class Issue6351NightlyInnerNullabilityTranslationTests {
    @Fact
    func ArrayElementNullabilityWidening_StringJoin_Assignment_And_ImmutableArrayTernary_BindCleanly() {
        let rendered = Render(`#nullable enable
using System;
using System.Collections.Immutable;
using System.Linq;
using System.Reflection;

namespace Corpus.Issue6351
{
    public static class Sample
    {
        public static string JoinPrefix(string[] segments)
        {
            return segments.Length == 1 ? "" : string.Join('/', segments, 0, segments.Length - 1);
        }

        public static System.Collections.Generic.IEnumerable<Type> ReadTypes(Assembly asm)
        {
            Type?[] definedTypes;
            try
            {
                definedTypes = asm.GetTypes();
            }
            catch (ReflectionTypeLoadException ex)
            {
                definedTypes = ex.Types;
            }
            foreach (var t in definedTypes)
            {
                if (t != null)
                {
                    yield return t;
                }
            }
        }

        public static string?[] Choose(ImmutableArray<string> explicitArgs, bool useExplicit)
        {
            var result = useExplicit
                ? explicitArgs.ToArray()
                : new string?[] { null };
            return result;
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains("System.Linq.Enumerable.ToArray[string?](segments)", rendered, StringComparison.Ordinal)
        Assert.Contains("System.Collections.Generic.IEnumerable[Type?]", rendered, StringComparison.Ordinal)
        Assert.DoesNotContain(
            "System.Linq.Enumerable.ToArray[Type?](asm.GetTypes())",
            rendered,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "System.Linq.Enumerable.ToArray[string?](explicitArgs.ToArray())",
            rendered,
            StringComparison.Ordinal
        )
        AssertBinds(rendered)
    }

    @Fact
    func ArrayCreationLocalFlowingToAnnotatedNullableArraySink_PromotesLocalWithoutCopy() {
        let rendered = Render(`#nullable enable
using System;
using System.Reflection;

namespace Corpus.Issue6352
{
    public static class Sample
    {
        public static bool Copy(string[] source, out string?[] target)
        {
            var identity = new string[source.Length];
            for (var i = 0; i < source.Length; i++)
            {
                identity[i] = source[i];
            }
            target = identity;
            return true;
        }

        public static object? Run(MethodInfo entryPoint)
        {
            var arguments = entryPoint.GetParameters().Length == 0
                ? null
                : new object[] { Array.Empty<string>() };
            return entryPoint.Invoke(null, arguments);
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.DoesNotContain("System.Linq.Enumerable.ToArray", rendered, StringComparison.Ordinal)
        Assert.Contains("default([]?object?)", rendered, StringComparison.Ordinal)
        Assert.Contains("[]object?{", rendered, StringComparison.Ordinal)
        AssertBinds(rendered)
    }

    @Fact
    func ObliviousAsyncDelegateParameterAndTaskEvent_PromoteTaskReturnAndBind() {
        let rendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6353
{
    public static class Downloader
    {
        public static async Task<byte[]> DownloadAsync(string url)
        {
            await Task.Yield();
            if (url == null)
            {
                return default;
            }
            byte[] data = new byte[1];
            return data;
        }
    }

    public class Library
    {
        public async Task AddCoversAsync(Func<string, Task<byte[]>> downloadFunc)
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
            await AddCoversAsync(url => Downloader.DownloadAsync(url));
        }
    }

    public class ViewModel
    {
        public event Func<string, Task<string>> BrowseFolderRequested;

        public string DownloadDirectory { get; set; }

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
        public void Attach(ViewModel vm)
        {
            vm.BrowseFolderRequested += BrowseFolderAsync;
            vm.BrowseFolderRequested -= BrowseFolderAsync;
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
        Assert.Contains("downloadFunc async (string?) -> []?uint8", rendered, StringComparison.Ordinal)
        Assert.Contains("event BrowseFolderRequested Func[string, Task[string?]]", rendered, StringComparison.Ordinal)
        Assert.Contains("DownloadDirectory = path!!", rendered, StringComparison.Ordinal)
        AssertBinds(rendered)
    }

    @Fact
    func TaskFromResultWithFirstOrDefault_SpellsNullableTypeArgument() {
        let rendered = Render(`#nullable enable
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;

namespace Corpus.Issue6353
{
    public sealed class Session
    {
        public string Alias { get; init; } = "";
    }

    public sealed class Service
    {
        private readonly List<Session> sessions = new();

        public Task<Session?> GetActiveAsync(string? activeAlias)
        {
            return Task.FromResult(sessions.FirstOrDefault(s => s.Alias == activeAlias));
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains("Task.FromResult[Session?]", rendered, StringComparison.Ordinal)
        AssertBinds(rendered)
    }

    @Fact
    func EfCoreNullableCollectionIncludeThenInclude_EmitsNonNullAssertionInExpressionTree() {
        let efStubSource = `#nullable enable
using System;
using System.Collections.Generic;
using System.Linq;
using System.Linq.Expressions;
using Microsoft.EntityFrameworkCore.Query;

namespace Microsoft.EntityFrameworkCore.Query
{
    public interface IIncludableQueryable<out TEntity, out TProperty> : IQueryable<TEntity> { }
}

namespace Microsoft.EntityFrameworkCore
{
    public static class EntityFrameworkQueryableExtensions
    {
        public static IIncludableQueryable<TEntity, TProperty> Include<TEntity, TProperty>(
            this IQueryable<TEntity> source,
            Expression<Func<TEntity, TProperty>> navigationPropertyPath) where TEntity : class => throw new NotImplementedException();

        public static IIncludableQueryable<TEntity, TProperty> ThenInclude<TEntity, TPreviousProperty, TProperty>(
            this IIncludableQueryable<TEntity, IEnumerable<TPreviousProperty>> source,
            Expression<Func<TPreviousProperty, TProperty>> navigationPropertyPath) where TEntity : class => throw new NotImplementedException();

        public static IIncludableQueryable<TEntity, TProperty> ThenInclude<TEntity, TPreviousProperty, TProperty>(
            this IIncludableQueryable<TEntity, TPreviousProperty> source,
            Expression<Func<TPreviousProperty, TProperty>> navigationPropertyPath) where TEntity : class => throw new NotImplementedException();
    }
}
`
        let querySource = `#nullable enable
using System.Collections.Generic;
using System.Linq;
using Microsoft.EntityFrameworkCore;

namespace Corpus.Issue6353
{
    public sealed class Genre { }
    public sealed class Rung { public Genre? Genre { get; set; } }
    public sealed class Ladder { public ICollection<Rung>? Rungs { get; set; } }
    public sealed class Book { public ICollection<Ladder>? Ladders { get; set; } }

    public static class Query
    {
        public static IQueryable<Book> Load(IQueryable<Book> books) =>
            books
                .Include(b => b.Ladders)
                .ThenInclude(l => l.Rungs)
                .ThenInclude(r => r.Genre);
    }
}
`
        using let efFixture = CSharpFixture(efStubSource, assemblyName: "EfStub6353")
        let efRef = MetadataReference.CreateFromFile(efFixture.AssemblyPath)
        let project = LoadProject(querySource, "EfQuery6353", NullableContextOptions.Enable, []MetadataReference{efRef})
        let doc = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, doc.SemanticModel, doc.FilePath)
        let unit = CSharpToGSharpTranslator().TranslateDocument(doc, context)
        let rendered = GSharpPrinter.Print(unit)
        Assert.Contains(".Include((b Book) -> b.Ladders!!)", rendered, StringComparison.Ordinal)
        Assert.Contains(".ThenInclude((l Ladder) -> l.Rungs!!)", rendered, StringComparison.Ordinal)
        Assert.Contains(".ThenInclude((r Rung) -> r.Genre)", rendered, StringComparison.Ordinal)
        using let resolver = efFixture.RuntimeReferences()
        let result = TranslationTestValidation.AssertBinds(resolver, rendered)!!
        Assert.True(
            result.Success,
            "Translated EF Core query must bind cleanly. Errors:\n" + string.Join("\n", result.Errors) +
                "\n\nPrinted:\n" +
                rendered
        )
    }

    @Fact
    func CrossProjectObliviousSiblingScalarAndContainerFlow_PropagatesAcrossProjects() {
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

namespace Data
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
using Data;

namespace Core
{
    public record AccountAlias(string AccountId, string Alias);

    internal record BookCompositeLists(List<string> BookAsins);

    public class Library
    {
        public IEnumerable<AccountAlias> GetAliases()
        {
            string alias = null;
            return new[] { new AccountAlias("1", alias) };
        }

        public void Load(BooksDbContext db)
        {
            var bcl = new BookCompositeLists(db.Books.Select(b => b.Asin).ToList());
            _ = bcl.BookAsins.Count;
        }
    }
}
`
        let appSource = `#nullable enable
using System;
using System.Collections.Generic;
using System.Linq;
using Core;
using Data;

namespace App
{
    public sealed record LibraryItem
    {
        public string[] Authors { get; init; } = Array.Empty<string>();
    }

    public sealed class Service
    {
        public Dictionary<string, string> ReadAliases(Library lib)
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
using App;

namespace Server
{
    public static class Mapper
    {
        public static object ToDto(LibraryItem item) => new { authors = item.Authors };

        public static LibraryItem Make(string[] authors) => new LibraryItem { Authors = authors };

        public static LibraryItem MakeLiteral() => new LibraryItem { Authors = new[] { "A" } };
    }
}
`
        let dataProject = LoadProject(dataSource, "Data6353", NullableContextOptions.Disable, nil)
        let dataRef = dataProject.Compilation.ToMetadataReference()
        let coreProject = LoadProject(
            coreSource,
            "Core6353",
            NullableContextOptions.Disable,
            []MetadataReference{dataRef}
        )
        let coreRef = coreProject.Compilation.ToMetadataReference()
        let appProject = LoadProject(
            appSource,
            "App6353",
            NullableContextOptions.Enable,
            []MetadataReference{dataRef, coreRef}
        )
        let appRef = appProject.Compilation.ToMetadataReference()
        let serverProject = LoadProject(
            serverSource,
            "Server6353",
            NullableContextOptions.Enable,
            []MetadataReference{dataRef, coreRef, appRef}
        )
        let allCompilations = []CSharpCompilation{
            dataProject.Compilation,
            coreProject.Compilation,
            appProject.Compilation,
            serverProject.Compilation
        }
        let TranslateOne = func (project LoadedCSharpProject) string {
            let doc = Assert.Single(project.Documents)
            let context = TranslationContext(
                project.Compilation,
                doc.SemanticModel,
                doc.FilePath,
                siblingCompilations: allCompilations
            )
            let unit = CSharpToGSharpTranslator().TranslateDocument(doc, context)
            Assert.DoesNotContain(
                context.Diagnostics,
                (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
            )
            return GSharpPrinter.Print(unit)
        }
        let coreGs = TranslateOne(coreProject)
        let appGs = TranslateOne(appProject)
        let serverGs = TranslateOne(serverProject)
        Assert.Contains("BookAsins List[string?]", coreGs, StringComparison.Ordinal)
        Assert.Contains("Dictionary[string, string?](StringComparer.Ordinal)", appGs, StringComparison.Ordinal)
        Assert.Contains("Array.Empty[string?]()", appGs, StringComparison.Ordinal)
        Assert.Contains("prop Authors []string?", appGs, StringComparison.Ordinal)
        Assert.Contains("Authors: []string?{\"A\"}", serverGs, StringComparison.Ordinal)
        Assert.Contains("func Make(authors []string?)", serverGs, StringComparison.Ordinal)
        Assert.DoesNotContain("System.Linq.Enumerable.ToArray", serverGs, StringComparison.Ordinal)
        Assert.Contains("authors []string?", serverGs, StringComparison.Ordinal)
    }

    @Fact
    func SharedArrayStoragePromotion_PreservesAliasAndMutationSemanticsAtRuntime() {
        let rendered = Render(`#nullable enable
using System;

namespace Corpus.Issue6351Alias
{
    public static class Sample
    {
        public static void Set(string?[] x)
        {
            x[0] = "changed";
        }

        public static void Forward(string[] items)
        {
            Set(items);
        }

        public static string Run()
        {
            var arr = new string[] { "before" };
            Forward(arr);
            return arr[0];
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.DoesNotContain("System.Linq.Enumerable.ToArray", rendered, StringComparison.Ordinal)
        Assert.Contains("func Forward(items []string?)", rendered, StringComparison.Ordinal)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            rendered,
            "Console.WriteLine(Corpus.Issue6351Alias.Sample.Run())",
            "changed"
        )
    }

    @Fact
    func UnpromotableArrayNullabilityConversion_ReportsUnsupportedInsteadOfCopying() {
        let aliasDiagnostics = TranslateDiagnostics(`#nullable enable
using System;

namespace Corpus.Issue6351UnsupportedAlias
{
    public static class Sample
    {
        public static void Set(string?[] x)
        {
            x[0] = "changed";
        }

        public static string Run(string csv)
        {
            var arr = csv.Split(',');
            Set(arr);
            return arr[0];
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains(
            aliasDiagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )

        let widenDiagnostics = TranslateDiagnostics(`#nullable enable
using System;

namespace Corpus.Issue6351UnsupportedWiden
{
    public static class Sample
    {
        public static object?[] Widen(string csv)
        {
            return csv.Split(',');
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains(
            widenDiagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func CovariantArrayCast_PreservesRuntimeType_ForPromotedLocal_DirectCreation_And_SiblingPromotedSink() {
        let rendered = Render(`#nullable enable
using System;

namespace Corpus.Issue6351CovariantCast
{
    public static class Sample
    {
        public static object?[] MakeFromLocal()
        {
            var items = new string[] { "a" };
            return items;
        }

        public static object?[] MakeDirectArrow() => new string[] { "a" };

        public static object?[] MakeDirectBlock()
        {
            return new string[] { "a" };
        }

        public static string Run()
        {
            var a = MakeFromLocal();
            var b = MakeDirectArrow();
            var c = MakeDirectBlock();
            var mismatchCount = 0;
            foreach (var arr in new[] { a, b, c })
            {
                try
                {
                    arr[0] = 42;
                }
                catch (ArrayTypeMismatchException)
                {
                    mismatchCount++;
                }
            }
            return $"{a[0]}|{b[0]}|{c[0]}|{mismatchCount}";
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.DoesNotContain("System.Linq.Enumerable.ToArray", rendered, StringComparison.Ordinal)
        Assert.Contains("cast[[]object?](items)", rendered, StringComparison.Ordinal)
        Assert.Contains("cast[[]object?]([]string?{\"a\"})", rendered, StringComparison.Ordinal)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            rendered,
            "Console.WriteLine(Corpus.Issue6351CovariantCast.Sample.Run())",
            "a|a|a|3"
        )

        let siblingSource = `namespace Sibling6351
{
    public class Holder
    {
        public object[] Items { get; set; }

        public void SeedNull()
        {
            Items = new object[] { null };
        }
    }
}
`
        let consumerSource = `#nullable enable
using Sibling6351;

namespace Consumer6351
{
    public static class Writer
    {
        public static void WriteLocal(Holder holder)
        {
            var items = new string[] { "a" };
            holder.Items = items;
        }

        public static void WriteDirect(Holder holder)
        {
            holder.Items = new string[] { "a" };
        }
    }
}
`
        let siblingProject = LoadProject(siblingSource, "Sibling6351", NullableContextOptions.Disable, nil)
        let siblingRef = siblingProject.Compilation.ToMetadataReference()
        let consumerProject = LoadProject(
            consumerSource,
            "Consumer6351",
            NullableContextOptions.Enable,
            []MetadataReference{siblingRef}
        )
        let allCompilations = []CSharpCompilation{siblingProject.Compilation, consumerProject.Compilation}
        let doc = Assert.Single(consumerProject.Documents)
        let context = TranslationContext(
            consumerProject.Compilation,
            doc.SemanticModel,
            doc.FilePath,
            siblingCompilations: allCompilations
        )
        let unit = CSharpToGSharpTranslator().TranslateDocument(doc, context)
        Assert.DoesNotContain(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        let consumerGs = GSharpPrinter.Print(unit)
        Assert.DoesNotContain("System.Linq.Enumerable.ToArray", consumerGs, StringComparison.Ordinal)
        Assert.Contains("cast[[]object?](items)", consumerGs, StringComparison.Ordinal)
        Assert.Contains("cast[[]object?]([]string?{\"a\"})", consumerGs, StringComparison.Ordinal)
    }

    @Fact
    func IndependentlyLoadedProviderAndConsumer_RemapDelegateAndEventHandlers_AcrossProjectGraphs() {
        let providerSource = `using System;
using System.Threading.Tasks;

namespace Provider6351
{
    public class Service
    {
        public event Func<string, Task<string>> BrowseRequested;

        public async Task AddCoversAsync(Func<string, Task<byte[]>> downloadFunc)
        {
            byte[] img = await downloadFunc("u");
            if (img == null) return;
            _ = img.Length;
        }

        public async Task SeedCoverAsync()
        {
            await AddCoversAsync(async (string url) =>
            {
                await Task.Yield();
                return url.Length > 0 ? new byte[1] : null;
            });
        }

        public async Task BrowseAsync()
        {
            if (BrowseRequested != null)
            {
                string dir = await BrowseRequested("init");
                if (dir != null) _ = dir.Length;
            }
        }
    }
}
`
        let consumerSource = `#nullable enable
using System.Threading.Tasks;
using Provider6351;

namespace Consumer6351
{
    public static class Runner
    {
        public static async Task RunAsync(Service service)
        {
            service.BrowseRequested += async (string initial) =>
            {
                await Task.Yield();
                return initial.Length > 0 ? initial : null;
            };
            await service.AddCoversAsync(async (string url) =>
            {
                await Task.Yield();
                return url.Length > 0 ? new byte[1] : null;
            });
        }
    }
}
`
        let providerProject = LoadProject(providerSource, "Provider6351", NullableContextOptions.Disable, nil)
        let peStream = MemoryStream()
        let emitResult = providerProject.Compilation.Emit(peStream)
        Assert.True(emitResult.Success, "Provider PE emit must succeed.")
        let independentRef = MetadataReference.CreateFromImage(peStream.ToArray())
        let consumerProject = LoadProject(
            consumerSource,
            "Consumer6351Indep",
            NullableContextOptions.Enable,
            []MetadataReference{independentRef}
        )
        let allCompilations = []CSharpCompilation{providerProject.Compilation, consumerProject.Compilation}
        let doc = Assert.Single(providerProject.Documents)
        let context = TranslationContext(
            providerProject.Compilation,
            doc.SemanticModel,
            doc.FilePath,
            siblingCompilations: []CSharpCompilation{providerProject.Compilation},
            repositoryCompilations: allCompilations
        )
        let unit = CSharpToGSharpTranslator().TranslateDocument(doc, context)
        Assert.DoesNotContain(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        let providerGs = GSharpPrinter.Print(unit)
        Assert.Contains("async (string) -> []?uint8", providerGs, StringComparison.Ordinal)
        Assert.Contains("Func[string, Task[string?]]", providerGs, StringComparison.Ordinal)
    }

    @Fact
    func SiblingSignatureGroupOverrideAndInterfaceMembers_PropagatePromotedContainerPositions() {
        let providerSource = `namespace SigGroup6351
{
    public interface IStore
    {
        object[] GetItems();
        void Take(object[] items);
    }

    public class BaseStore : IStore
    {
        public virtual object[] GetItems()
        {
            return new object[] { null };
        }

        public virtual void Take(object[] items)
        {
            items[0] = null;
        }
    }

    public class DerivedStore : BaseStore
    {
        public override object[] GetItems()
        {
            return new object[] { "ok" };
        }

        public override void Take(object[] items)
        {
            base.Take(items);
        }

        public static void Seed(IStore store)
        {
            store.Take(new object[] { null });
        }
    }
}
`
        let consumerSource = `#nullable enable
using SigGroup6351;

namespace SigGroupConsumer6351
{
    public static class Caller
    {
        public static object UseInterface(IStore store)
        {
            store.Take(new string[] { "a" });
            return new { items = store.GetItems() };
        }

        public static object UseDerived(DerivedStore store)
        {
            store.Take(new string[] { "b" });
            return new { items = store.GetItems() };
        }
    }
}
`
        let providerProject = LoadProject(providerSource, "SigGroup6351", NullableContextOptions.Disable, nil)
        let peStream = MemoryStream()
        let emitResult = providerProject.Compilation.Emit(peStream)
        Assert.True(emitResult.Success, "SigGroup provider PE emit must succeed.")
        let independentRef = MetadataReference.CreateFromImage(peStream.ToArray())
        let consumerProject = LoadProject(
            consumerSource,
            "SigGroupConsumer6351",
            NullableContextOptions.Enable,
            []MetadataReference{independentRef}
        )
        let allCompilations = []CSharpCompilation{providerProject.Compilation, consumerProject.Compilation}
        let doc = Assert.Single(consumerProject.Documents)
        let context = TranslationContext(
            consumerProject.Compilation,
            doc.SemanticModel,
            doc.FilePath,
            siblingCompilations: allCompilations
        )
        let unit = CSharpToGSharpTranslator().TranslateDocument(doc, context)
        Assert.DoesNotContain(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        let consumerGs = GSharpPrinter.Print(unit)
        Assert.Contains("cast[[]object?]([]string?{\"a\"})", consumerGs, StringComparison.Ordinal)
        Assert.Contains("cast[[]object?]([]string?{\"b\"})", consumerGs, StringComparison.Ordinal)
        Assert.Contains("items []object?", consumerGs, StringComparison.Ordinal)
    }

    @Fact
    func GenericMethodGroupConversion_BlocksSharedArrayStoragePromotion() {
        let diagnostics = TranslateDiagnostics(`#nullable enable
using System;

namespace Corpus.Issue6351GenericMethodGroup
{
    public static class Sample
    {
        public static void Set(string?[] x)
        {
            x[0] = "changed";
        }

        public static void Forward<T>(string[] items)
        {
            Set(items);
        }

        public static Action<string[]> GetCallback()
        {
            Action<string[]> callback = Forward<int>;
            return callback;
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains(
            diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func StringJoinAndConcatObjectArrayOverloads_PreserveIdentityOrReportUnsupported() {
        let rendered = Render(`#nullable enable
using System;

namespace Corpus.Issue6351ObjectConcat
{
    public sealed class Mutator
    {
        private readonly object[] _target;

        public Mutator(object[] target)
        {
            _target = target;
        }

        public override string ToString()
        {
            _target[1] = "changed";
            return "mutated:";
        }
    }

    public static class Sample
    {
        public static string Run()
        {
            var values = new object[2];
            values[0] = new Mutator(values);
            values[1] = "before";
            return string.Concat(values);
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.DoesNotContain("System.Linq.Enumerable.ToArray", rendered, StringComparison.Ordinal)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            rendered,
            "Console.WriteLine(Corpus.Issue6351ObjectConcat.Sample.Run())",
            "mutated:changed"
        )

        let unpromotableDiagnostics = TranslateDiagnostics(`#nullable enable
using System;

namespace Corpus.Issue6351ObjectConcatUnsupported
{
    public static class Sample
    {
        public static string Combine(object[] values)
        {
            _ = System.MemoryExtensions.AsSpan(values);
            return string.Concat(values);
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains(
            unpromotableDiagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func VirtualAssemblyGetTypes_ReportsUnsupportedWhenMutatedOrEscaping() {
        let mutateDiagnostics = TranslateDiagnostics(`#nullable enable
using System;
using System.Reflection;

namespace Corpus.Issue6351VirtualGetTypesMutate
{
    public static class Sample
    {
        public static void Mutate(Assembly asm)
        {
            Type?[] types = asm.GetTypes();
            types[0] = null;
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains(
            mutateDiagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )

        let escapeDiagnostics = TranslateDiagnostics(`#nullable enable
using System;
using System.Reflection;

namespace Corpus.Issue6351VirtualGetTypesEscape
{
    public static class Sample
    {
        public static Type?[] Escape(Assembly asm)
        {
            return asm.GetTypes();
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains(
            escapeDiagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func ObliviousOverrideAndInterfaceDelegateParameterAndEventGroups_PromoteConsistentlyOrReportUnsupported() {
        let rendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6351GroupPromotion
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
                string updated = await Changed("init");
                if (updated != null) _ = updated.Length;
            }
        }
    }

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
    }

    public static class Caller
    {
        public static async Task InvokeAsync(BaseRunner runner)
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
`, nullable: NullableContextOptions.Disable)
        // Interface, base, and override must all carry the exact same promoted contracts.
        Assert.DoesNotContain("async () -> string)", rendered, StringComparison.Ordinal)
        Assert.DoesNotContain("Func[string, Task[string]]", rendered, StringComparison.Ordinal)
        Assert.Contains("async () -> string?", rendered, StringComparison.Ordinal)
        Assert.Contains("Func[string, Task[string?]]", rendered, StringComparison.Ordinal)
        AssertBinds(rendered)

        // Frozen external metadata interface with non-null Task<string> cannot change, so
        // implementing it in oblivious code and passing a nullable handler reports Unsupported.
        let externalIfaceSource = `#nullable enable
using System;
using System.Threading.Tasks;

namespace ExternalContract6351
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
using ExternalContract6351;

namespace ImplContract6351
{
    public class Runner : IFrozenRunner
    {
        public event Func<string, Task<string>> Changed;

        public async Task RunAsync(Func<Task<string>> callback)
        {
            _ = await callback();
        }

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
        let extProject = LoadProject(externalIfaceSource, "ExternalContract6351", NullableContextOptions.Enable, nil)
        let peStream = MemoryStream()
        let emitResult = extProject.Compilation.Emit(peStream)
        Assert.True(emitResult.Success, "External contract PE emit must succeed.")
        let extRef = MetadataReference.CreateFromImage(peStream.ToArray())
        let implProject = LoadProject(
            implSource,
            "ImplContract6351",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )
        let doc = Assert.Single(implProject.Documents)
        let context = TranslationContext(implProject.Compilation, doc.SemanticModel, doc.FilePath)
        let _ = CSharpToGSharpTranslator().TranslateDocument(doc, context)
        Assert.Contains(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "unmodifiable member",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func CustomGenericTaskDelegateEvent_DoesNotCorruptInputTypeArgument() {
        let rendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6351CustomDelegateEvent
{
    public delegate Task<string> Handler<T>(T value);

    public class Host
    {
        public event Handler<Task<object>> E;

        public void Subscribe()
        {
            E += async (Task<object> input) =>
            {
                await input;
                return null;
            };
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("Handler[Task[object]]", rendered, StringComparison.Ordinal)
        Assert.DoesNotContain("Handler[Task[object?]]", rendered, StringComparison.Ordinal)
    }

    @Fact
    func TopLevelGlobalStatementNullableArrayLocal_ScansCompilationUnitForMutations() {
        let source = `#nullable enable
using System;
using System.Reflection;

Type?[]? types = Assembly.GetExecutingAssembly().GetTypes();
types[0] = null;
`
        let baseProject = CSharpProjectLoader.LoadInMemory(
            [](string, source string){("TopLevel6351.cs", source)},
            CSharpProjectLoader.RuntimeReferences(),
            "TopLevel6351"
        )
        let enabledComp = baseProject.Compilation.WithOptions(
            baseProject
                .Compilation
                .Options
                .WithOutputKind(OutputKind.ConsoleApplication)
                .WithNullableContextOptions(NullableContextOptions.Enable)
        )
        let doc = Assert.Single(baseProject.Documents)
        let tree = doc.SyntaxTree
        let loadedDoc = LoadedDocument(doc.FilePath, tree, enabledComp.GetSemanticModel(tree))
        let context = TranslationContext(enabledComp, loadedDoc.SemanticModel, loadedDoc.FilePath)
        let unit = CSharpToGSharpTranslator().TranslateDocument(loadedDoc, context)
        let rendered = GSharpPrinter.Print(unit)
        Assert.DoesNotContain("System.Collections.Generic.IEnumerable[Type?]", rendered, StringComparison.Ordinal)
        Assert.Contains(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func StringJoinWithLaterSideEffectingArgument_PreservesMutationOrderOrReportsUnsupported() {
        let rendered = Render(`#nullable enable
using System;

namespace Corpus.Issue6351StringJoinOrder
{
    public static class Sample
    {
        public static int Mutate(string[] values)
        {
            values[0] = "changed";
            return 0;
        }

        public static string Run()
        {
            var values = new string[] { "before" };
            return string.Join('/', values, Mutate(values), 1);
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.DoesNotContain("System.Linq.Enumerable.ToArray", rendered, StringComparison.Ordinal)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            rendered,
            "Console.WriteLine(Corpus.Issue6351StringJoinOrder.Sample.Run())",
            "changed"
        )

        let unpromotableDiagnostics = TranslateDiagnostics(`#nullable enable
using System;

namespace Corpus.Issue6351StringJoinOrderUnsupported
{
    public static class Sample
    {
        public static int Mutate(string[] values)
        {
            values[0] = "changed";
            return 0;
        }

        public static string Run(string csv)
        {
            var values = csv.Split(',');
            return string.Join('/', values, Mutate(values), 1);
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains(
            unpromotableDiagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func ExplicitInterfaceAndCustomAccessorEvent_PromoteConsistentlyWithInterfaceGroup() {
        let rendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6351ExplicitEvent
{
    public interface IChanged
    {
        event Func<string, Task<string>> Changed;
        event Func<string, Task<string>> Forwarded;
    }

    public class Impl : IChanged
    {
        private Func<string, Task<string>> _handler;
        private event Func<string, Task<string>> _backing;

        event Func<string, Task<string>> IChanged.Changed
        {
            add { _handler = value; }
            remove { _handler = null; }
        }

        event Func<string, Task<string>> IChanged.Forwarded
        {
            add { _backing += value; }
            remove { _backing -= value; }
        }

        public static void Subscribe(IChanged target)
        {
            target.Changed += async s =>
            {
                await Task.Yield();
                return s.Length > 0 ? s : null;
            };
            target.Forwarded += async s =>
            {
                await Task.Yield();
                return s.Length > 0 ? s : null;
            };
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        // Interface events, explicit-interface custom accessor events, backing field, and
        // forwarded backing event must all promote consistently and bind cleanly.
        Assert.Contains("event (IChanged) Changed Func[string, Task[string?]]", rendered, StringComparison.Ordinal)
        Assert.Contains("event (IChanged) Forwarded Func[string, Task[string?]]", rendered, StringComparison.Ordinal)
        Assert.Contains("event _backing Func[string, Task[string?]]", rendered, StringComparison.Ordinal)
        Assert.DoesNotContain("event Changed Func[string, Task[string]]", rendered, StringComparison.Ordinal)
        Assert.DoesNotContain("event (IChanged) Changed Func[string, Task[string]]", rendered, StringComparison.Ordinal)
        AssertBinds(rendered)

        // When a custom event accessor passes `value` to unmodifiable external storage,
        // promotion cannot keep backing storage compatible and reports Unsupported.
        let externalSinkSource = `#nullable enable
using System;
using System.Threading.Tasks;

namespace ExternalEventSink6351
{
    public static class Sink
    {
        public static Func<string, Task<string>>? Stored;
    }
}
`
        let implSource = `using System;
using System.Threading.Tasks;
using ExternalEventSink6351;

namespace ImplEventSink6351
{
    public class Host
    {
        public event Func<string, Task<string>> Changed
        {
            add { Sink.Stored = value; }
            remove { Sink.Stored = null; }
        }

        public void Subscribe()
        {
            Changed += async s =>
            {
                await Task.Yield();
                return s.Length > 0 ? s : null;
            };
        }
    }
}
`
        let extProject = LoadProject(externalSinkSource, "ExternalEventSink6351", NullableContextOptions.Enable, nil)
        let peStream = MemoryStream()
        let emitResult = extProject.Compilation.Emit(peStream)
        Assert.True(emitResult.Success, "External sink PE emit must succeed.")
        let extRef = MetadataReference.CreateFromImage(peStream.ToArray())
        let implProject = LoadProject(
            implSource,
            "ImplEventSink6351",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )
        let doc = Assert.Single(implProject.Documents)
        let context = TranslationContext(implProject.Compilation, doc.SemanticModel, doc.FilePath)
        let _ = CSharpToGSharpTranslator().TranslateDocument(doc, context)
        Assert.Contains(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "unmodifiable member",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func PeReferencedProviderOverrideAndInterfaceGroup_CanonicalizesSourceAcrossProjects() {
        let providerSource = `using System;
using System.Threading.Tasks;

namespace PeProvider6351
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
using PeProvider6351;

namespace PeConsumer6351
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
        let providerProject = LoadProject(providerSource, "PeProvider6351", NullableContextOptions.Disable, nil)
        let peStream = MemoryStream()
        let emitResult = providerProject.Compilation.Emit(peStream)
        Assert.True(emitResult.Success, "PE provider emit must succeed.")
        let providerRef = MetadataReference.CreateFromImage(peStream.ToArray())
        let consumerProject = LoadProject(
            consumerSource,
            "PeConsumer6351",
            NullableContextOptions.Disable,
            []MetadataReference{providerRef}
        )
        let allCompilations = []CSharpCompilation{providerProject.Compilation, consumerProject.Compilation}
        let TranslateOne = func (project LoadedCSharpProject, deps[]CSharpCompilation) string {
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
        let providerGs = TranslateOne(providerProject, []CSharpCompilation{providerProject.Compilation})
        let consumerGs = TranslateOne(consumerProject, allCompilations)
        Assert.Contains("async () -> string?", providerGs, StringComparison.Ordinal)
        Assert.Contains("Func[string, Task[string?]]", providerGs, StringComparison.Ordinal)
        Assert.Contains("async () -> string?", consumerGs, StringComparison.Ordinal)
        Assert.Contains("Func[string, Task[string?]]", consumerGs, StringComparison.Ordinal)
        Assert.DoesNotContain("async () -> string)", providerGs, StringComparison.Ordinal)
        Assert.DoesNotContain("async () -> string)", consumerGs, StringComparison.Ordinal)
    }

    @Fact
    func StringJoinWithImplicitConversionCastOrUnaryOperatorArgument_DoesNotCopyBeforeSideEffects() {
        let rendered = Render(`#nullable enable
using System;

namespace Corpus.Issue6351ConversionOrder
{
    public readonly struct MutatingIndex
    {
        private readonly string[] _values;

        public MutatingIndex(string[] values)
        {
            _values = values;
        }

        public static implicit operator int(MutatingIndex index)
        {
            index._values[0] = "changed";
            return 0;
        }
    }

    public static class Sample
    {
        public static string Run()
        {
            var values = new string[] { "before" };
            var idx = new MutatingIndex(values);
            return string.Join('/', values, idx, 1);
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.DoesNotContain("System.Linq.Enumerable.ToArray", rendered, StringComparison.Ordinal)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            rendered,
            "Console.WriteLine(Corpus.Issue6351ConversionOrder.Sample.Run())",
            "changed"
        )

        let implicitConvDiag = TranslateDiagnostics(`#nullable enable
using System;

namespace Corpus.Issue6351ImplicitConvUnsupported
{
    public readonly struct MutatingIndex
    {
        private readonly string[] _values;
        public MutatingIndex(string[] values) { _values = values; }
        public static implicit operator int(MutatingIndex index) { index._values[0] = "changed"; return 0; }
    }

    public static class Sample
    {
        public static string Run(string csv)
        {
            var values = csv.Split(',');
            var idx = new MutatingIndex(values);
            return string.Join('/', values, idx, 1);
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains(
            implicitConvDiag,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )

        let explicitCastDiag = TranslateDiagnostics(`#nullable enable
using System;

namespace Corpus.Issue6351ExplicitCastUnsupported
{
    public readonly struct ExplicitIndex
    {
        private readonly string[] _values;
        public ExplicitIndex(string[] values) { _values = values; }
        public static explicit operator int(ExplicitIndex index) { index._values[0] = "changed"; return 0; }
    }

    public static class Sample
    {
        public static string Run(string csv)
        {
            var values = csv.Split(',');
            var idx = new ExplicitIndex(values);
            return string.Join('/', values, (int)idx, 1);
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains(
            explicitCastDiag,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )

        let unaryOpDiag = TranslateDiagnostics(`#nullable enable
using System;

namespace Corpus.Issue6351UnaryOpUnsupported
{
    public readonly struct UnaryIndex
    {
        private readonly string[] _values;
        public UnaryIndex(string[] values) { _values = values; }
        public static int operator -(UnaryIndex index) { index._values[0] = "changed"; return 0; }
    }

    public static class Sample
    {
        public static string Run(string csv)
        {
            var values = csv.Split(',');
            var idx = new UnaryIndex(values);
            return string.Join('/', values, -idx, 1);
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains(
            unaryOpDiag,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func DerivedClassInheritingBaseMethodAndEventForFrozenInterface_ReportsUnsupported() {
        let externalIfaceSource = `#nullable enable
using System;
using System.Threading.Tasks;

namespace ExternalInheritedContract6351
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
using ExternalInheritedContract6351;

namespace ImplInheritedContract6351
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
    }

    public static class Driver
    {
        public static async Task DriveAsync(BaseRunner runner)
        {
            runner.Changed += async s =>
            {
                await Task.Yield();
                return null;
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
        let extProject = LoadProject(
            externalIfaceSource,
            "ExternalInheritedContract6351",
            NullableContextOptions.Enable,
            nil
        )
        let peStream = MemoryStream()
        let emitResult = extProject.Compilation.Emit(peStream)
        Assert.True(emitResult.Success, "External inherited contract PE emit must succeed.")
        let extRef = MetadataReference.CreateFromImage(peStream.ToArray())
        let implProject = LoadProject(
            implSource,
            "ImplInheritedContract6351",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )
        let doc = Assert.Single(implProject.Documents)
        let context = TranslationContext(implProject.Compilation, doc.SemanticModel, doc.FilePath)
        let _ = CSharpToGSharpTranslator().TranslateDocument(doc, context)
        Assert.Contains(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious event 'Changed'",
                StringComparison.Ordinal
            ) == true &&
                d.Message?.Contains("unmodifiable member", StringComparison.Ordinal) == true
        )
        Assert.Contains(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious delegate parameter 'callback'",
                StringComparison.Ordinal
            ) == true &&
                d.Message?.Contains("unmodifiable member", StringComparison.Ordinal) == true
        )
    }

    @Fact
    func ByRefArrayElementConsumers_BlockIncompatiblePromotionAndAllowNullableByRef() {
        let rendered = Render(`#nullable enable
using System;

namespace Corpus.Issue6351ByRefElemOk
{
    public static class Sample
    {
        public static void Set(string?[] x)
        {
            x[0] = "set";
        }

        public static void ResetNullable(ref string? x)
        {
            x = "reset";
        }

        public static string Run()
        {
            var a = new string[] { "a" };
            Set(a);
            ResetNullable(ref a[0]);
            return a[0]!;
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.DoesNotContain("System.Linq.Enumerable.ToArray", rendered, StringComparison.Ordinal)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            rendered,
            "Console.WriteLine(Corpus.Issue6351ByRefElemOk.Sample.Run())",
            "reset"
        )

        let incompatibleDiag = TranslateDiagnostics(`#nullable enable
using System;

namespace Corpus.Issue6351ByRefElemConflict
{
    public static class Sample
    {
        public static void Set(string?[] x)
        {
            x[0] = "set";
        }

        public static void Reset(ref string x)
        {
            x = "reset";
        }

        public static string Run()
        {
            var a = new string[] { "a" };
            Set(a);
            Reset(ref a[0]);
            return a[0];
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains(
            incompatibleDiag,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func StringJoinWithStaticReadOnlyFieldLaterArgument_PreservesTypeInitializerOrderOrReportsUnsupported() {
        let rendered = Render(`#nullable enable
using System;

namespace Corpus.Issue6351StaticReadOnlyOrder
{
    public static class Holder
    {
        public static string[]? Target;
    }

    public static class Indices
    {
        public static readonly int Start = Init();

        private static int Init()
        {
            if (Holder.Target != null)
            {
                Holder.Target[0] = "changed";
            }
            return 0;
        }
    }

    public static class Sample
    {
        public static string Run()
        {
            var values = new string[] { "before" };
            Holder.Target = values;
            return string.Join('/', values, Indices.Start, 1);
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.DoesNotContain("System.Linq.Enumerable.ToArray", rendered, StringComparison.Ordinal)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            rendered,
            "Console.WriteLine(Corpus.Issue6351StaticReadOnlyOrder.Sample.Run())",
            "changed"
        )

        let unpromotableDiag = TranslateDiagnostics(`#nullable enable
using System;

namespace Corpus.Issue6351StaticReadOnlyUnsupported
{
    public static class Indices
    {
        public static string[]? Target;
        public static readonly int Start = Init();

        private static int Init()
        {
            if (Target != null)
            {
                Target[0] = "changed";
            }
            return 0;
        }
    }

    public static class Sample
    {
        public static string Run(string csv)
        {
            var values = csv.Split(',');
            Indices.Target = values;
            return string.Join('/', values, Indices.Start, 1);
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains(
            unpromotableDiag,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func StringJoinWithStringPlusObjectLaterArgument_PreservesToStringMutationOrReportsUnsupported() {
        let rendered = Render(`#nullable enable
using System;

namespace Corpus.Issue6351StringConcatObjOrder
{
    public sealed class Mutator
    {
        private readonly string[] _values;

        public Mutator(string[] values)
        {
            _values = values;
        }

        public override string ToString()
        {
            _values[0] = "changed";
            return "";
        }
    }

    public static class Sample
    {
        public static string Run()
        {
            var values = new string[] { "before" };
            object m = new Mutator(values);
            return string.Join('/', values, ("" + m).Length, 1);
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.DoesNotContain("System.Linq.Enumerable.ToArray", rendered, StringComparison.Ordinal)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            rendered,
            "Console.WriteLine(Corpus.Issue6351StringConcatObjOrder.Sample.Run())",
            "changed"
        )

        let unpromotableDiag = TranslateDiagnostics(`#nullable enable
using System;

namespace Corpus.Issue6351StringConcatObjUnsupported
{
    public sealed class Mutator
    {
        private readonly string[] _values;
        public Mutator(string[] values) { _values = values; }
        public override string ToString() { _values[0] = "changed"; return ""; }
    }

    public static class Sample
    {
        public static string Run(string csv)
        {
            var values = csv.Split(',');
            object m = new Mutator(values);
            return string.Join('/', values, ("" + m).Length, 1);
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains(
            unpromotableDiag,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func CustomEventAccessorCallingSourceMethodImplementingFrozenInterface_ReportsUnsupported() {
        let externalIfaceSource = `#nullable enable
using System;
using System.Threading.Tasks;

namespace ExternalIndirectSink6351
{
    public interface IFrozenStore
    {
        void Store(Func<Task<string>> handler);
        Func<Task<string>>? Handler { get; set; }
    }
}
`
        let implSource = `using System;
using System.Threading.Tasks;
using ExternalIndirectSink6351;

namespace ImplIndirectSink6351
{
    public class Host : IFrozenStore
    {
        public void Store(Func<Task<string>> handler)
        {
            _ = handler;
        }

        public Func<Task<string>> Handler { get; set; }

        public event Func<Task<string>> StoredViaMethod
        {
            add { Store(value); }
            remove { }
        }

        public event Func<Task<string>> StoredViaProperty
        {
            add { Handler = value; }
            remove { Handler = null; }
        }

        public void Subscribe()
        {
            StoredViaMethod += async () =>
            {
                await Task.Yield();
                return null;
            };
            StoredViaProperty += async () =>
            {
                await Task.Yield();
                return null;
            };
        }
    }
}
`
        let extProject = LoadProject(
            externalIfaceSource,
            "ExternalIndirectSink6351",
            NullableContextOptions.Enable,
            nil
        )
        let peStream = MemoryStream()
        let emitResult = extProject.Compilation.Emit(peStream)
        Assert.True(emitResult.Success, "External indirect sink PE emit must succeed.")
        let extRef = MetadataReference.CreateFromImage(peStream.ToArray())
        let implProject = LoadProject(
            implSource,
            "ImplIndirectSink6351",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )
        let doc = Assert.Single(implProject.Documents)
        let context = TranslationContext(implProject.Compilation, doc.SemanticModel, doc.FilePath)
        let _ = CSharpToGSharpTranslator().TranslateDocument(doc, context)
        Assert.Contains(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious event 'StoredViaMethod'",
                StringComparison.Ordinal
            ) == true &&
                d.Message?.Contains("unmodifiable member", StringComparison.Ordinal) == true
        )
        Assert.Contains(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious event 'StoredViaProperty'",
                StringComparison.Ordinal
            ) == true &&
                d.Message?.Contains("unmodifiable member", StringComparison.Ordinal) == true
        )
    }

    @Fact
    func PromotedDelegateParameter_PropagatesToStoredFieldAndForwardedHelperAndBinds() {
        let rendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6351StoredCallback
{
    public class Host
    {
        private Func<Task<string>> _saved;

        public void Store(Func<Task<string>> cb)
        {
            _saved = cb;
            Forward(cb);
        }

        private void Forward(Func<Task<string>> next)
        {
            _saved = next;
        }

        public void Drive()
        {
            Store(async () =>
            {
                await Task.Yield();
                return null;
            });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.DoesNotContain("async () -> string)", rendered, StringComparison.Ordinal)
        Assert.Contains("async () -> string?", rendered, StringComparison.Ordinal)
        AssertBinds(rendered)
    }

    @Fact
    func OwningMethodConvertedToNonNullableDelegate_ReportsUnsupportedInsteadOfBreakingMethodGroup() {
        let diagnostics = TranslateDiagnostics(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6351MethodGroupDelegateParam
{
    public class Host
    {
        public void Run(Func<Task<string>> cb)
        {
            _ = cb;
        }

        public void Drive()
        {
            Action<Func<Task<string>>> saved = Run;
            saved(async () =>
            {
                await Task.Yield();
                return "ok";
            });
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
            diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious delegate parameter 'cb'",
                StringComparison.Ordinal
            ) == true &&
                d.Message?.Contains("method-group", StringComparison.Ordinal) == true
        )
    }

    @Fact
    func ValueProducingAssignmentToNullableArrayLocal_DoesNotUseCovariantEnumerableStorage() {
        let source = `#nullable enable
using System;
using System.Reflection;

namespace Corpus.Issue6351ValueAssignment
{
    public static class Sample
    {
        public static int ReadLength(Assembly asm)
        {
            Type?[] types;
            return (types = asm.GetTypes()).Length;
        }
    }
}
`
        let project = LoadProject(source, "Test6351ValueAssign", NullableContextOptions.Enable, nil)
        let document = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
        let unit = CSharpToGSharpTranslator().TranslateDocument(document, context)
        let rendered = GSharpPrinter.Print(unit)
        Assert.DoesNotContain("System.Collections.Generic.IEnumerable[Type?]", rendered, StringComparison.Ordinal)
        Assert.Contains(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func ValueProducingAssignmentEscapingArrayPromotion_BlocksPromotionAndReportsUnsupported() {
        let diagnostics = TranslateDiagnostics(`#nullable enable
using System;

namespace Corpus.Issue6351AssignmentEscape
{
    public static class Sample
    {
        public static void Set(string?[] x)
        {
            x[0] = "changed";
        }

        public static void Run(Action<string[]> consume)
        {
            var a = new string[] { "a" };
            Set(a);
            consume(a = new string[] { "b" });
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains(
            diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func CachedUnsupportedDelegateAndEventVerdicts_ReportOnEveryFreshTranslationContext() {
        let externalIfaceSource = `#nullable enable
using System;
using System.Threading.Tasks;

namespace ExternalCachedReport6351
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
using ExternalCachedReport6351;

namespace ImplCachedReport6351
{
    public class Runner : IFrozenRunner
    {
        public event Func<string, Task<string>> Changed;

        public async Task RunAsync(Func<Task<string>> callback)
        {
            _ = await callback();
        }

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
        let extProject = LoadProject(
            externalIfaceSource,
            "ExternalCachedReport6351",
            NullableContextOptions.Enable,
            nil
        )
        let peStream = MemoryStream()
        let emitResult = extProject.Compilation.Emit(peStream)
        Assert.True(emitResult.Success, "External PE emit must succeed.")
        let extRef = MetadataReference.CreateFromImage(peStream.ToArray())
        let implProject = LoadProject(
            implSource,
            "ImplCachedReport6351",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )
        let doc = Assert.Single(implProject.Documents)
        let firstContext = TranslationContext(implProject.Compilation, doc.SemanticModel, doc.FilePath)
        let _ = CSharpToGSharpTranslator().TranslateDocument(doc, firstContext)
        let secondContext = TranslationContext(implProject.Compilation, doc.SemanticModel, doc.FilePath)
        let _ = CSharpToGSharpTranslator().TranslateDocument(doc, secondContext)
        for ctx in[]TranslationContext{firstContext, secondContext} {
            Assert.Contains(
                ctx.Diagnostics,
                (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                    "oblivious event 'Changed'",
                    StringComparison.Ordinal
                ) == true
            )
            Assert.Contains(
                ctx.Diagnostics,
                (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                    "oblivious delegate parameter 'callback'",
                    StringComparison.Ordinal
                ) == true
            )
        }
    }

    @Fact
    func ExpressionTreeCovariantArrayCast_PreservedWhileNullabilityProjectionReportsUnsupported() {
        let rendered = Render(`#nullable enable
using System;
using System.Linq.Expressions;

namespace Corpus.Issue6351ExprTreeCast
{
    public static class Sample
    {
        public static int Count(object[] xs) => xs.Length;

        public static Expression<Func<string[], int>> Build()
        {
            Expression<Func<string[], int>> e = xs => Count(xs);
            return e;
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains("cast[[]object](xs)", rendered, StringComparison.Ordinal)
        AssertBinds(rendered)

        let nullProjDiagnostics = TranslateDiagnostics(`#nullable enable
using System;
using System.Linq.Expressions;

namespace Corpus.Issue6351ExprTreeNullProj
{
    public static class Sample
    {
        public static Expression<Func<string[], string>> Build()
        {
            Expression<Func<string[], string>> e = xs => string.Join('/', xs, 0, xs.Length);
            return e;
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains(
            nullProjDiagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func SameNameCrossAssemblyAliasedOverrideAndEvent_RetainsFrozenExternalBaseAndReportsUnsupported() {
        let externalSource = `#nullable enable
using System;
using System.Threading.Tasks;

namespace N
{
    public class Host
    {
        public virtual event Func<string, Task<string>>? Changed;

        public virtual Task Run(Func<Task<string>> cb)
        {
            _ = Changed;
            return cb();
        }
    }
}
`
        let appSource = `extern alias ext;
using System;
using System.Threading.Tasks;

namespace N
{
    public class Host : ext::N.Host
    {
        public override event Func<string, Task<string>> Changed;

        public override Task Run(Func<Task<string>> cb)
        {
            return cb();
        }

        public async Task DriveAsync()
        {
            Changed += async s =>
            {
                await Task.Yield();
                return null;
            };
            await Run(async () =>
            {
                await Task.Yield();
                return null;
            });
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExtBase6351", NullableContextOptions.Enable, nil)
        let peStream = MemoryStream()
        let emitResult = extProject.Compilation.Emit(peStream)
        Assert.True(emitResult.Success, "External base PE emit must succeed.")
        let aliasedRef = MetadataReference.CreateFromImage(
            peStream.ToArray(),
            MetadataReferenceProperties.Assembly.WithAliases(ImmutableArray.Create("ext"))
        )
        let appProject = LoadProject(
            appSource,
            "AppDerived6351",
            NullableContextOptions.Disable,
            []MetadataReference{aliasedRef}
        )
        let doc = Assert.Single(appProject.Documents)
        let context = TranslationContext(appProject.Compilation, doc.SemanticModel, doc.FilePath)
        let _ = CSharpToGSharpTranslator().TranslateDocument(doc, context)
        Assert.Contains(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious delegate parameter 'cb'",
                StringComparison.Ordinal
            ) == true
        )
        Assert.Contains(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious event 'Changed'",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func CustomEventAccessorInterfaceTypedBackingSink_TraversesImplementationToFrozenInterface() {
        let externalSource = `#nullable enable
using System;
using System.Threading.Tasks;

namespace ExternalPropSink6351
{
    public interface IFrozen
    {
        Func<Task<string>>? Handler { get; set; }
    }
}
`
        let source = `using System;
using System.Threading.Tasks;
using ExternalPropSink6351;

namespace LocalPropSink6351
{
    public interface ILocal
    {
        Func<Task<string>> Handler { get; set; }
    }

    public class Impl : ILocal, IFrozen
    {
        public Func<Task<string>> Handler { get; set; }
    }

    public class Host
    {
        private ILocal _sink;

        public event Func<Task<string>> Changed
        {
            add { _sink.Handler = value; }
            remove { _sink.Handler = null; }
        }

        public void Subscribe()
        {
            Changed += async () =>
            {
                await Task.Yield();
                return null;
            };
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExternalPropSink6351", NullableContextOptions.Enable, nil)
        let peStream = MemoryStream()
        let emitResult = extProject.Compilation.Emit(peStream)
        Assert.True(emitResult.Success, "External prop sink PE emit must succeed.")
        let extRef = MetadataReference.CreateFromImage(peStream.ToArray())
        let localProject = LoadProject(
            source,
            "LocalPropSink6351",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )
        let doc = Assert.Single(localProject.Documents)
        let context = TranslationContext(localProject.Compilation, doc.SemanticModel, doc.FilePath)
        let _ = CSharpToGSharpTranslator().TranslateDocument(doc, context)
        Assert.Contains(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious event 'Changed'",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func PromotedDelegateParameterForwardedToEventSubscription_PromotesEventAndBinds() {
        let rendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6351ParamToEvent
{
    public class Host
    {
        public event Func<Task<string>> Changed;

        public void Store(Func<Task<string>> cb)
        {
            Changed += cb;
        }

        public void Drive()
        {
            Store(async () =>
            {
                await Task.Yield();
                return null;
            });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("event Changed Func[Task[string?]]", rendered, StringComparison.Ordinal)
        Assert.Contains("async () -> string?", rendered, StringComparison.Ordinal)
        AssertBinds(rendered)
    }

    @Fact
    func FlowDrivenDelegateParameterForwarding_RespectsTargetMethodGroupConversionAndReportsUnsupported() {
        let diagnostics = TranslateDiagnostics(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6351FlowMethodGroup
{
    public class Host
    {
        public void Store(Func<Task<string>> cb)
        {
            Forward(cb);
        }

        public void Forward(Func<Task<string>> next)
        {
            _ = next;
        }

        public void Drive()
        {
            Action<Func<Task<string>>> saved = Forward;
            saved(async () =>
            {
                await Task.Yield();
                return "ok";
            });
            Store(async () =>
            {
                await Task.Yield();
                return null;
            });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious delegate parameter 'next'",
                StringComparison.Ordinal
            ) == true &&
                d.Message?.Contains("method-group", StringComparison.Ordinal) == true
        )
    }

    @Fact
    func ImplicitInByRefArrayElementConsumer_BlocksPromotionAndAllowsNullableIn() {
        let rendered = Render(`#nullable enable
using System;

namespace Corpus.Issue6351ImplicitInOk
{
    public static class Sample
    {
        public static void Set(string?[] x)
        {
            x[0] = "changed";
        }

        public static string ReadNullable(in string? x) => x ?? "nil";

        public static string Run()
        {
            var a = new string[] { "a" };
            Set(a);
            return ReadNullable(a[0]);
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.DoesNotContain("System.Linq.Enumerable.ToArray", rendered, StringComparison.Ordinal)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            rendered,
            "Console.WriteLine(Corpus.Issue6351ImplicitInOk.Sample.Run())",
            "changed"
        )

        let incompatibleDiag = TranslateDiagnostics(`#nullable enable
using System;

namespace Corpus.Issue6351ImplicitInConflict
{
    public static class Sample
    {
        public static void Set(string?[] x)
        {
            x[0] = "changed";
        }

        public static string Read(in string x) => x;

        public static string Run()
        {
            var a = new string[] { "a" };
            Set(a);
            return Read(a[0]);
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains(
            incompatibleDiag,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func CustomEventAccessorBackingMethodWithMethodGroupConversion_ReportsUnsupported() {
        let diagnostics = TranslateDiagnostics(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6351EventBackingMethodGroup
{
    public class Host
    {
        private Func<Task<string>> _saved;

        public void Store(Func<Task<string>> handler)
        {
            _saved = handler;
        }

        public event Func<Task<string>> Changed
        {
            add { Store(value); }
            remove { _saved = null; }
        }

        public void Drive()
        {
            Action<Func<Task<string>>> saved = Store;
            saved(async () =>
            {
                await Task.Yield();
                return "ok";
            });
            Changed += async () =>
            {
                await Task.Yield();
                return null;
            };
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains(
            diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious event 'Changed'",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func RecursiveAndMutuallyRecursiveDelegateForwarding_PromoteToFixedPointAndBind() {
        let rendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6351RecursiveDelegateForwarding
{
    public class Host
    {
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

        public async Task Drive()
        {
            _ = await Run(async () =>
            {
                await Task.Yield();
                return null;
            }, 2);
            _ = await Pong(async () =>
            {
                await Task.Yield();
                return null;
            }, 2);
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("func Run(cb async () -> string?, n int32)", rendered, StringComparison.Ordinal)
        Assert.Contains("func Ping(cb async () -> string?, n int32)", rendered, StringComparison.Ordinal)
        Assert.Contains("func Pong(cb async () -> string?, n int32)", rendered, StringComparison.Ordinal)
        AssertBinds(rendered)
    }

    @Fact
    func ConditionalMemberBindingInvocation_AllowsDelegateAndArrayPromotion() {
        let delegateRendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6351ConditionalMemberBindingDelegate
{
    public class Host
    {
        public Task<string> Run(Func<Task<string>> cb) => cb();

        public static void Drive(Host host)
        {
            _ = host?.Run(async () =>
            {
                await Task.Yield();
                return null;
            });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("func Run(cb async () -> string?)", delegateRendered, StringComparison.Ordinal)
        AssertBinds(delegateRendered)

        let arrayRendered = Render(`#nullable enable
using System;

namespace Corpus.Issue6351ConditionalMemberBindingArray
{
    public class Receiver
    {
        public void Forward(string?[] items)
        {
            items[0] = "updated";
        }

        public static string Drive(Receiver? receiver)
        {
            var items = new string[] { "a" };
            receiver?.Forward(items);
            return items[0];
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.DoesNotContain("System.Linq.Enumerable.ToArray", arrayRendered, StringComparison.Ordinal)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            arrayRendered,
            "Console.WriteLine(Corpus.Issue6351ConditionalMemberBindingArray.Receiver.Drive(Corpus.Issue6351ConditionalMemberBindingArray.Receiver()))",
            "updated"
        )
    }

    @Fact
    func StoredNullableAndFlowPromotedCallbackSubscribedToEvent_PromotesEventOrReportsUnsupported() {
        let rendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6351StoredCallbackEvent
{
    public class Host
    {
        private Func<Task<string>> _saved;
        private Func<Task<string>> _backing;
        public Func<Task<string>> SavedProp { get; set; }

        public event Func<Task<string>> ChangedField;
        public event Func<Task<string>> ChangedProp;
        public event Func<Task<string>> ChangedLocal;
        public event Func<Task<string>> ChangedExplicit;
        public event Func<Task<string>> ChangedCustom
        {
            add { _backing = value; }
            remove { _backing = null; }
        }

        public void Store(Func<Task<string>> cb)
        {
            _saved = cb;
            SavedProp = cb;
            var localSaved = cb;
            ChangedField += _saved;
            ChangedProp += SavedProp;
            ChangedLocal += localSaved;
            ChangedCustom += _saved;
        }

#nullable enable
        public void SubscribeExplicit(Func<Task<string?>> explicitHandler)
        {
            ChangedExplicit += explicitHandler;
        }
#nullable disable

        public void Drive()
        {
            Store(async () =>
            {
                await Task.Yield();
                return null;
            });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("event ChangedField Func[Task[string?]]", rendered, StringComparison.Ordinal)
        Assert.Contains("event ChangedProp Func[Task[string?]]", rendered, StringComparison.Ordinal)
        Assert.Contains("event ChangedLocal Func[Task[string?]]", rendered, StringComparison.Ordinal)
        Assert.Contains("event ChangedExplicit Func[Task[string?]]", rendered, StringComparison.Ordinal)
        Assert.Contains("event ChangedCustom Func[Task[string?]]", rendered, StringComparison.Ordinal)
        AssertBinds(rendered)

        let externalSource = `#nullable enable
using System;
using System.Threading.Tasks;

namespace ExternalFrozenEvent6351
{
    public interface IFrozenEvent
    {
        event Func<Task<string>>? Changed;
    }
}
`
        let localSource = `using System;
using System.Threading.Tasks;
using ExternalFrozenEvent6351;

namespace LocalFrozenEvent6351
{
    public class Impl : IFrozenEvent
    {
        private Func<Task<string>> _saved;
        public event Func<Task<string>> Changed;

        public void Store(Func<Task<string>> cb)
        {
            _saved = cb;
            Changed += _saved;
        }

        public void Drive()
        {
            Store(async () =>
            {
                await Task.Yield();
                return null;
            });
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExternalFrozenEvent6351", NullableContextOptions.Enable, nil)
        let peStream = MemoryStream()
        let emitResult = extProject.Compilation.Emit(peStream)
        Assert.True(emitResult.Success, "External frozen event PE emit must succeed.")
        let extRef = MetadataReference.CreateFromImage(peStream.ToArray())
        let localProject = LoadProject(
            localSource,
            "LocalFrozenEvent6351",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )
        let doc = Assert.Single(localProject.Documents)
        let context = TranslationContext(localProject.Compilation, doc.SemanticModel, doc.FilePath)
        let _ = CSharpToGSharpTranslator().TranslateDocument(doc, context)
        Assert.Contains(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious event 'Changed'",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func ArrayMethodGroupOnNonRepresentativeOverrideOrInterfaceMember_BlocksPromotionAndReportsUnsupported() {
        let baseMethodGroupDiag = TranslateDiagnostics(`#nullable enable
using System;

namespace Corpus.Issue6351NonRepOverrideMethodGroup
{
    public class Base
    {
        public virtual void Run(string[] items)
        {
            Set(items);
        }

        private static void Set(string?[] xs)
        {
            xs[0] = "changed";
        }
    }

    public class Derived : Base
    {
        public override void Run(string[] items)
        {
            base.Run(items);
        }

        public static void Drive(Base baseTypedReceiver, Derived derivedReceiver)
        {
            Action<string[]> saved = baseTypedReceiver.Run;
            saved(new string[] { "a" });
            derivedReceiver.Run(new string[] { "b" });
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains(
            baseMethodGroupDiag,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )

        let derivedMethodGroupDiag = TranslateDiagnostics(`#nullable enable
using System;

namespace Corpus.Issue6351NonRepDerivedMethodGroup
{
    public class Base
    {
        public virtual void Run(string[] items)
        {
            Set(items);
        }

        private static void Set(string?[] xs)
        {
            xs[0] = "changed";
        }
    }

    public class Derived : Base
    {
        public override void Run(string[] items)
        {
            base.Run(items);
        }

        public static void Drive(Base baseTypedReceiver, Derived derivedReceiver)
        {
            Action<string[]> saved = derivedReceiver.Run;
            saved(new string[] { "a" });
            baseTypedReceiver.Run(new string[] { "b" });
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains(
            derivedMethodGroupDiag,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )

        let ifaceMethodGroupDiag = TranslateDiagnostics(`#nullable enable
using System;

namespace Corpus.Issue6351NonRepInterfaceMethodGroup
{
    public interface IRunner
    {
        void Run(string[] items);
    }

    public class Impl : IRunner
    {
        public void Run(string[] items)
        {
            Set(items);
        }

        private static void Set(string?[] xs)
        {
            xs[0] = "changed";
        }

        public static void Drive(IRunner ifaceReceiver, Impl implReceiver)
        {
            Action<string[]> saved = ifaceReceiver.Run;
            saved(new string[] { "a" });
            implReceiver.Run(new string[] { "b" });
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.Contains(
            ifaceMethodGroupDiag,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "cannot preserve array reference identity",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func EnumerableToArrayOnCapturingCollection_PreservesRetainedAliasWithoutExtraCopy() {
        let rendered = Render(`#nullable enable
using System;
using System.Collections;
using System.Collections.Generic;
using System.Linq;

namespace Corpus.Issue6351EnumerableToArrayAlias
{
    public sealed class CapturingCollection : ICollection<string>
    {
        public string[]? Captured;
        public int Count => 1;
        public bool IsReadOnly => true;
        public void Add(string item) => throw new NotSupportedException();
        public void Clear() => throw new NotSupportedException();
        public bool Contains(string item) => item == "a";
        public void CopyTo(string[] array, int arrayIndex)
        {
            Captured = array;
            array[arrayIndex] = "a";
        }
        public bool Remove(string item) => throw new NotSupportedException();
        public IEnumerator<string> GetEnumerator()
        {
            yield return "a";
        }
        IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
    }

    public static class Sample
    {
        public static string RunStatic()
        {
            var capturingCollection = new CapturingCollection();
            string?[] items = Enumerable.ToArray<string>(capturingCollection);
            items[0] = "changed-static";
            return capturingCollection.Captured?[0] ?? "none";
        }

        public static string RunExtension()
        {
            var capturingCollection = new CapturingCollection();
            string?[] items = capturingCollection.ToArray();
            items[0] = "changed-ext";
            return capturingCollection.Captured?[0] ?? "none";
        }

        public static string RunConditional(bool flag)
        {
            var capturingCollection = new CapturingCollection();
            string?[]? items = flag ? Enumerable.ToArray<string>(capturingCollection) : null;
            items![0] = "changed-cond";
            return capturingCollection.Captured?[0] ?? "none";
        }
    }
}
`, nullable: NullableContextOptions.Enable)
        Assert.DoesNotContain("System.Linq.Enumerable.ToArray[string?]", rendered, StringComparison.Ordinal)
        Assert.Contains("Enumerable.ToArray[string?](capturingCollection)", rendered, StringComparison.Ordinal)
        Assert.Contains("capturingCollection.ToArray[string?]()", rendered, StringComparison.Ordinal)
        LocalFunctionHoistTranslationTests.CompileAndRun(
            rendered,
            "Console.WriteLine(Corpus.Issue6351EnumerableToArrayAlias.Sample.RunStatic() + \"|\" + Corpus.Issue6351EnumerableToArrayAlias.Sample.RunExtension() + \"|\" + Corpus.Issue6351EnumerableToArrayAlias.Sample.RunConditional(true))",
            "changed-static|changed-ext|changed-cond"
        )
    }

    @Fact
    func DownstreamNullableCallback_DoesNotRewriteUpstreamLibraryParameterAndReportsUnsupported() {
        let libSource = `using System;
using System.Threading.Tasks;

namespace UpstreamLib6351
{
    public class Runner
    {
        public Task<string> Run(Func<Task<string>> cb) => cb();
    }
}
`
        let consumerSource = `using System;
using System.Threading.Tasks;
using UpstreamLib6351;

namespace DownstreamConsumer6351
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
        let libProject = LoadProject(libSource, "UpstreamLib6351", NullableContextOptions.Disable, nil)
        let peStream = MemoryStream()
        let emitResult = libProject.Compilation.Emit(peStream)
        Assert.True(emitResult.Success, "UpstreamLib6351 PE emit must succeed.")
        let libRef = MetadataReference.CreateFromImage(peStream.ToArray())
        let consumerProject = LoadProject(
            consumerSource,
            "DownstreamConsumer6351",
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
    }

    @Fact
    func SameSignatureLocalFunctionsInDifferentBlocks_DoNotSharePromotionCache() {
        let rendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6351LocalFunctionKeys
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

        public static async Task Other()
        {
            async Task<string> Run(Func<Task<string>> cb) => await cb();
            _ = await Run(() => Task.FromResult("fixed"));
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("async () -> string?", rendered, StringComparison.Ordinal)
        Assert.Contains("async () -> string)", rendered, StringComparison.Ordinal)
        AssertBinds(rendered)
    }

    @Fact
    func FactoryReturnedNullableCallbackSubscribedToEvent_PromotesEventAndBinds() {
        let rendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6351FactoryHandlerEvent
{
    public class Host
    {
        private Func<Task<string>> _saved;
        public event Func<Task<string>> Changed;
        public event Func<Task<string>> ChangedFlow;

#nullable enable
        private static Func<Task<string?>> MakeHandler() => async () =>
        {
            await Task.Yield();
            return null;
        };
#nullable disable

        private Func<Task<string>> MakeFlowHandler() => _saved;

        public void Store(Func<Task<string>> cb)
        {
            _saved = cb;
            Changed += MakeHandler();
            ChangedFlow += MakeFlowHandler();
        }

        public void Drive()
        {
            Store(async () =>
            {
                await Task.Yield();
                return null;
            });
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("event Changed Func[Task[string?]]", rendered, StringComparison.Ordinal)
        Assert.Contains("event ChangedFlow Func[Task[string?]]", rendered, StringComparison.Ordinal)
        AssertBinds(rendered)

        let externalSource = `#nullable enable
using System;
using System.Threading.Tasks;

namespace ExternalFactoryEvent6351
{
    public interface IFrozenFactoryEvent
    {
        event Func<Task<string>>? Changed;
    }
}
`
        let localSource = `using System;
using System.Threading.Tasks;
using ExternalFactoryEvent6351;

namespace LocalFactoryEvent6351
{
    public class Impl : IFrozenFactoryEvent
    {
        public event Func<Task<string>> Changed;

#nullable enable
        private static Func<Task<string?>> MakeHandler() => async () =>
        {
            await Task.Yield();
            return null;
        };
#nullable disable

        public void Wire()
        {
            Changed += MakeHandler();
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExternalFactoryEvent6351", NullableContextOptions.Enable, nil)
        let peStream = MemoryStream()
        let emitResult = extProject.Compilation.Emit(peStream)
        Assert.True(emitResult.Success, "External factory event PE emit must succeed.")
        let extRef = MetadataReference.CreateFromImage(peStream.ToArray())
        let localProject = LoadProject(
            localSource,
            "LocalFactoryEvent6351",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )
        let doc = Assert.Single(localProject.Documents)
        let context = TranslationContext(localProject.Compilation, doc.SemanticModel, doc.FilePath)
        let _ = CSharpToGSharpTranslator().TranslateDocument(doc, context)
        Assert.Contains(
            context.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported && d.Message?.Contains(
                "oblivious event 'Changed'",
                StringComparison.Ordinal
            ) == true
        )
    }

    @Fact
    func CyclicEventForwarding_PromotesOrderIndependentlyInBothDeclarationOrders() {
        let abRendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6351CyclicEventsAB
{
    public class Host
    {
        public event Func<Task<string>> A;
        public event Func<Task<string>> B;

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
        Assert.Contains("event A Func[Task[string?]]", abRendered, StringComparison.Ordinal)
        Assert.Contains("event B Func[Task[string?]]", abRendered, StringComparison.Ordinal)
        AssertBinds(abRendered)

        let baRendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6351CyclicEventsBA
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
    func CopiedPromotedFieldLikeEventIntoDelegateStorage_PromotesStorageAndBinds() {
        let rendered = Render(`using System;
using System.Threading.Tasks;

namespace Corpus.Issue6351EventCopyToStorage
{
    public class Host
    {
        private Func<Task<string>> _saved;
        public Func<Task<string>> SavedProp { get; set; }
        public event Func<Task<string>> Changed;

        public void Copy()
        {
            Changed += async () =>
            {
                await Task.Yield();
                return null;
            };
            _saved = Changed;
            SavedProp = Changed;
            var local = Changed;
            _saved = local;
        }
    }
}
`, nullable: NullableContextOptions.Disable)
        Assert.Contains("event Changed Func[Task[string?]]", rendered, StringComparison.Ordinal)
        Assert.Contains("var _saved async () -> string?", rendered, StringComparison.Ordinal)
        Assert.Contains("prop SavedProp async () -> string?", rendered, StringComparison.Ordinal)
        AssertBinds(rendered)
    }

    shared {
        private func TranslateDiagnostics(source string, nullable NullableContextOptions) IReadOnlyList[
            TranslationDiagnostic
        ] {
            let project = LoadProject(source, "Test6351Diag", nullable, nil)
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
            let project = LoadProject(source, "Test6351", nullable, nil)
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
