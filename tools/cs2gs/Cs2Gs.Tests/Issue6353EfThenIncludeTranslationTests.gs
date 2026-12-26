// <copyright file="Issue6353EfThenIncludeTranslationTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Pipeline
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

/// Issue #6353: EF Core collection `ThenInclude` requires a non-null
/// `IEnumerable<TPreviousProperty>` receiver argument under #4321/#6265.
/// `cs2gs` emits reference `!!` on nullable collection navigations feeding
/// collection `ThenInclude`, and `ExpressionTreeLowerer` erases that `!!`
/// so EF Core still observes a pure `MemberExpression` tree at runtime.
class Issue6353EfThenIncludeTranslationTests {
    @Fact
    func AnnotatedNullableCollectionIncludeThenInclude_TranslatesVerifiesAndPreservesMemberExpressions() {
        using let efFixture = CSharpFixture(EfStubSource, assemblyName: "EfStub6353Annotated")
        let efRef = MetadataReference.CreateFromFile(efFixture.AssemblyPath)
        let querySource = `#nullable enable
using System.Collections.Generic;
using System.Linq;
using Microsoft.EntityFrameworkCore;

namespace Corpus.Issue6353Annotated
{
    public sealed class Genre { }
    public sealed class Rung { public Genre? Genre { get; set; } }
    public sealed class Ladder { public ICollection<Rung>? Rungs { get; set; } }
    public sealed class Book { public ICollection<Ladder>? Ladders { get; set; } }

    public static class Query
    {
        public static IQueryable<Book> LoadExtension(IQueryable<Book> books) =>
            books
                .Include(b => b.Ladders)
                .ThenInclude(l => l.Rungs)
                .ThenInclude(r => r.Genre);

        public static IQueryable<Book> LoadStaticAndParenthesized(IQueryable<Book> books) =>
            EntityFrameworkQueryableExtensions.ThenInclude(
                (EntityFrameworkQueryableExtensions.Include(books, (b => (b.Ladders)))),
                l => l.Rungs);
    }
}
`
        let project = LoadProject(
            querySource,
            "EfQuery6353Annotated",
            NullableContextOptions.Enable,
            []MetadataReference{efRef}
        )
        let doc = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, doc.SemanticModel, doc.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(doc, context))

        Assert.Contains(".Include((b Book) -> b.Ladders!!)", printed, StringComparison.Ordinal)
        Assert.Contains(".ThenInclude((l Ladder) -> l.Rungs!!)", printed, StringComparison.Ordinal)
        Assert.Contains(".ThenInclude((r Rung) -> r.Genre)", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("r.Genre!!", printed, StringComparison.Ordinal)
        Assert.Contains("EntityFrameworkQueryableExtensions.Include(books,", printed, StringComparison.Ordinal)
        Assert.Contains("b.Ladders)!!", printed, StringComparison.Ordinal)

        using let resolver = efFixture.RuntimeReferences()
        TranslationTestValidation.AssertBinds(resolver, printed)

        let driver = `import System
import System.Linq
import Microsoft.EntityFrameworkCore
import Corpus.Issue6353Annotated

EntityFrameworkQueryableExtensions.RecordedBodies.Clear()
let books = EntityFrameworkQueryableExtensions.EmptyQuery[Book]()
let _ = Query.LoadExtension(books)
let extBodies = string.Join("|", EntityFrameworkQueryableExtensions.RecordedBodies)
EntityFrameworkQueryableExtensions.RecordedBodies.Clear()
let _ = Query.LoadStaticAndParenthesized(books)
let staticBodies = string.Join("|", EntityFrameworkQueryableExtensions.RecordedBodies)
Console.WriteLine(extBodies + ";" + staticBodies)`

        CompileVerifyAndRun(
            []string{printed},
            driver,
            []string{efFixture.AssemblyPath},
            "MemberAccess:Ladders|MemberAccess:Rungs|MemberAccess:Genre;MemberAccess:Ladders|MemberAccess:Rungs"
        )
    }

    @Fact
    func ObliviousCrossProjectDbSetCollectionIncludeThenInclude_StandaloneAndRepoAgreeAndRun() {
        using let efFixture = CSharpFixture(EfStubSource, assemblyName: "EfStub6353Oblivious")
        let efRef = MetadataReference.CreateFromFile(efFixture.AssemblyPath)
        let dataSource = `using System.Collections.Generic;
using Microsoft.EntityFrameworkCore;

namespace Oahu6353.Data
{
    public sealed class Genre { }
    public sealed class Rung { public Genre Genre { get; set; } }
    public sealed class Ladder { public ICollection<Rung> Rungs { get; set; } }
    public sealed class Book { public ICollection<Ladder> Ladders { get; set; } }

    public sealed class BookContext : DbContext
    {
        public DbSet<Book> Books { get; set; }
        public DbSet<Ladder> Ladders { get; set; }
    }
}
`
        let coreSource = `#nullable enable
using System.Linq;
using Microsoft.EntityFrameworkCore;
using Oahu6353.Data;

namespace Oahu6353.Core
{
    public static class BookLibrary
    {
        public static IQueryable<Book> Load(IQueryable<Book> books) =>
            books
                .Include(b => b.Ladders)
                .ThenInclude(l => l.Rungs)
                .ThenInclude(r => r.Genre);
    }
}
`
        let dataProject = LoadProject(
            dataSource,
            "OahuData6353",
            NullableContextOptions.Disable,
            []MetadataReference{efRef}
        )
        let dataDoc = Assert.Single(dataProject.Documents)
        let dataCompilation = dataProject.Compilation
        let dataRef = dataCompilation.ToMetadataReference()

        let coreProject = LoadProject(
            coreSource,
            "OahuCore6353",
            NullableContextOptions.Enable,
            []MetadataReference{efRef, dataRef}
        )
        let coreDoc = Assert.Single(coreProject.Documents)
        let coreCompilation = coreProject.Compilation

        let siblings = []CSharpCompilation{dataCompilation}
        let repository = []CSharpCompilation{dataCompilation, coreCompilation}

        let dataPrinted = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                dataDoc,
                TranslationContext(dataCompilation, dataDoc.SemanticModel, dataDoc.FilePath, nil, repository)
            )
        )
        let coreStandalonePrinted = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                coreDoc,
                TranslationContext(coreCompilation, coreDoc.SemanticModel, coreDoc.FilePath, siblings, nil)
            )
        )
        let coreRepoPrinted = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                coreDoc,
                TranslationContext(coreCompilation, coreDoc.SemanticModel, coreDoc.FilePath, siblings, repository)
            )
        )

        Assert.Equal(coreStandalonePrinted, coreRepoPrinted)
        Assert.Contains("ICollection[Ladder]?", dataPrinted, StringComparison.Ordinal)
        Assert.Contains("ICollection[Rung]?", dataPrinted, StringComparison.Ordinal)
        Assert.Contains(".Include((b Book) -> b.Ladders!!)", coreStandalonePrinted, StringComparison.Ordinal)
        Assert.Contains(".ThenInclude((l Ladder) -> l.Rungs!!)", coreStandalonePrinted, StringComparison.Ordinal)
        Assert.Contains(".ThenInclude((r Rung) -> r.Genre)", coreStandalonePrinted, StringComparison.Ordinal)
        Assert.DoesNotContain("r.Genre!!", coreStandalonePrinted, StringComparison.Ordinal)

        using let resolver = efFixture.RuntimeReferences()
        TranslationTestValidation.AssertBinds(resolver, dataPrinted, coreStandalonePrinted)

        let driver = `import System
import Microsoft.EntityFrameworkCore
import Oahu6353.Data
import Oahu6353.Core

EntityFrameworkQueryableExtensions.RecordedBodies.Clear()
let books = EntityFrameworkQueryableExtensions.EmptyQuery[Book]()
let _ = BookLibrary.Load(books)
Console.WriteLine(string.Join("|", EntityFrameworkQueryableExtensions.RecordedBodies))`

        CompileVerifyAndRun(
            []string{dataPrinted, coreStandalonePrinted},
            driver,
            []string{efFixture.AssemblyPath},
            "MemberAccess:Ladders|MemberAccess:Rungs|MemberAccess:Genre"
        )
    }

    @Fact
    func NonExpressionTreeAndNonEfCollectionThenInclude_DoNotReceiveSpuriousAssertion() {
        using let efFixture = CSharpFixture(EfStubSource, assemblyName: "EfStub6353Negative")
        let efRef = MetadataReference.CreateFromFile(efFixture.AssemblyPath)
        let querySource = `#nullable enable
using System;
using System.Collections.Generic;
using System.Linq;
using System.Linq.Expressions;
using Microsoft.EntityFrameworkCore;

namespace Corpus.Issue6353Negative
{
    public sealed class Rung { }
    public sealed class Ladder { public ICollection<Rung>? Rungs { get; set; } }
    public sealed class Book
    {
        public ICollection<Ladder>? Ladders { get; set; }
        public Ladder? PrimaryLadder { get; set; }
    }

    public interface ICustomIncludable<out TEntity, out TProperty> { }

    public static class CustomExtensions
    {
        public static ICustomIncludable<TEntity, TProperty> IncludeDelegate<TEntity, TProperty>(
            this IQueryable<TEntity> source,
            Func<TEntity, TProperty> delegatePath) => throw new NotImplementedException();

        public static ICustomIncludable<TEntity, TProperty> ThenIncludeDelegate<TEntity, TPreviousProperty, TProperty>(
            this ICustomIncludable<TEntity, IEnumerable<TPreviousProperty>> source,
            Func<TPreviousProperty, TProperty> delegatePath) => throw new NotImplementedException();

        public static ICustomIncludable<TEntity, TProperty> IncludeExpr<TEntity, TProperty>(
            this IQueryable<TEntity> source,
            Expression<Func<TEntity, TProperty>> path) => throw new NotImplementedException();

        public static ICustomIncludable<TEntity, TProperty> ThenIncludeExpr<TEntity, TPreviousProperty, TProperty>(
            this ICustomIncludable<TEntity, IEnumerable<TPreviousProperty>> source,
            Expression<Func<TPreviousProperty, TProperty>> path) => throw new NotImplementedException();
    }

    public static class Cases
    {
        // Executable delegate (not Expression<Func<...>>)
        public static ICustomIncludable<Book, ICollection<Rung>?> ExecutableDelegate(IQueryable<Book> books) =>
            books.IncludeDelegate(b => b.Ladders).ThenIncludeDelegate(l => l.Rungs);

        // Non-EF expression-tree extension methods
        public static ICustomIncludable<Book, ICollection<Rung>?> NonEfExpressionTree(IQueryable<Book> books) =>
            books.IncludeExpr(b => b.Ladders).ThenIncludeExpr(l => l.Rungs);

        // EF Core single-reference ThenInclude (not IEnumerable<TPreviousProperty>)
        public static IQueryable<Book> SingleReferenceThenInclude(IQueryable<Book> books) =>
            books.Include(b => b.PrimaryLadder).ThenInclude(l => l.Rungs);

        // EF Core trailing Include without ThenInclude
        public static IQueryable<Book> TrailingIncludeOnly(IQueryable<Book> books) =>
            books.Include(b => b.Ladders);
    }
}
`
        let project = LoadProject(
            querySource,
            "EfQuery6353Negative",
            NullableContextOptions.Enable,
            []MetadataReference{efRef}
        )
        let doc = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, doc.SemanticModel, doc.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(doc, context))

        Assert.DoesNotContain("b.Ladders!!", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("b.PrimaryLadder!!", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("l.Rungs!!", printed, StringComparison.Ordinal)
    }

    @Fact
    func NonNullNavigationAndFrozenObliviousImport_DoNotReceiveRedundantOrPlatformAssertion() {
        using let efFixture = CSharpFixture(EfStubSource, assemblyName: "EfStub6353NonNull")
        let efRef = MetadataReference.CreateFromFile(efFixture.AssemblyPath)
        let frozenObliviousSource = `#nullable disable
using System.Collections.Generic;

namespace FrozenOblivious6353
{
    public sealed class ExternalRung { }
    public sealed class ExternalLadder { public ICollection<ExternalRung> Rungs { get; set; } }
    public sealed class ExternalBook { public ICollection<ExternalLadder> Ladders { get; set; } }
}
`
        using let frozenFixture = CSharpFixture(frozenObliviousSource, assemblyName: "FrozenOblivious6353")
        let frozenRef = MetadataReference.CreateFromFile(frozenFixture.AssemblyPath)

        let querySource = `#nullable enable
using System.Collections.Generic;
using System.Linq;
using Microsoft.EntityFrameworkCore;

namespace Corpus.Issue6353NonNull
{
    public sealed class Rung { }
    public sealed class Ladder { public ICollection<Rung> Rungs { get; set; } = new List<Rung>(); }
    public sealed class Book
    {
        public ICollection<Ladder> Ladders { get; set; } = new List<Ladder>();
        public int? Count { get; set; }
    }

    public static class Query
    {
        public static IQueryable<Book> NonNullChain(IQueryable<Book> books) =>
            books
                .Include(b => b.Ladders)
                .ThenInclude(l => l.Rungs);

        public static IQueryable<Book> NullableValueTypeChain(IQueryable<Book> books) =>
            books
                .Include(b => b.Count)
                .ThenInclude(c => c.HasValue);

        public static IQueryable<Book> NarrowedCapturedCollectionChain(
            IQueryable<Book> books,
            ICollection<Ladder>? ladders)
        {
            if (ladders == null)
            {
                return books;
            }
            return books
                .Include(b => ladders)
                .ThenInclude(l => l.Rungs);
        }
    }
}
`
        let frozenQuerySource = `#nullable enable
using System.Linq;
using FrozenOblivious6353;
using Microsoft.EntityFrameworkCore;

namespace Corpus.Issue6353FrozenOblivious
{
    public static class FrozenQuery
    {
        public static IQueryable<ExternalBook> FrozenObliviousChain(IQueryable<ExternalBook> books, ExternalBook sample)
        {
            if (sample.Ladders == null)
            {
                return books;
            }
            return books
                .Include(b => b.Ladders)
                .ThenInclude(l => l.Rungs);
        }
    }
}
`
        let project = LoadProject(
            querySource,
            "EfQuery6353NonNull",
            NullableContextOptions.Enable,
            []MetadataReference{efRef}
        )
        let doc = Assert.Single(project.Documents)
        let context = TranslationContext(project.Compilation, doc.SemanticModel, doc.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(doc, context))

        Assert.DoesNotContain("b.Ladders!!", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("b.Count!!", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("ladders!!", printed, StringComparison.Ordinal)
        Assert.DoesNotContain("l.Rungs!!", printed, StringComparison.Ordinal)

        let frozenProject = LoadProject(
            frozenQuerySource,
            "EfQuery6353Frozen",
            NullableContextOptions.Enable,
            []MetadataReference{efRef, frozenRef}
        )
        let frozenDoc = Assert.Single(frozenProject.Documents)
        let frozenContext = TranslationContext(frozenProject.Compilation, frozenDoc.SemanticModel, frozenDoc.FilePath)
        let frozenPrinted = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(frozenDoc, frozenContext))

        Assert.DoesNotContain("b.Ladders!!", frozenPrinted, StringComparison.Ordinal)
        Assert.DoesNotContain("l.Rungs!!", frozenPrinted, StringComparison.Ordinal)

        let driver = `import System
import Microsoft.EntityFrameworkCore
import Corpus.Issue6353NonNull

EntityFrameworkQueryableExtensions.RecordedBodies.Clear()
let books = EntityFrameworkQueryableExtensions.EmptyQuery[Book]()
let _ = Query.NonNullChain(books)
Console.WriteLine(string.Join("|", EntityFrameworkQueryableExtensions.RecordedBodies))`

        CompileVerifyAndRun(
            []string{printed},
            driver,
            []string{efFixture.AssemblyPath},
            "MemberAccess:Ladders|MemberAccess:Rungs"
        )
    }

    shared {
        private let EfStubSource string = `#nullable enable
using System;
using System.Collections;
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
    public abstract class DbContext { }

    public abstract class DbSet<TEntity> : IQueryable<TEntity> where TEntity : class
    {
        public abstract Type ElementType { get; }
        public abstract Expression Expression { get; }
        public abstract IQueryProvider Provider { get; }
        public abstract IEnumerator<TEntity> GetEnumerator();
        IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
    }

    internal sealed class StubDbSet<TEntity> : DbSet<TEntity> where TEntity : class
    {
        private static readonly IQueryable<TEntity> Inner = Array.Empty<TEntity>().AsQueryable();
        public override Type ElementType => Inner.ElementType;
        public override Expression Expression => Inner.Expression;
        public override IQueryProvider Provider => Inner.Provider;
        public override IEnumerator<TEntity> GetEnumerator() => Inner.GetEnumerator();
    }

    internal sealed class StubIncludable<TEntity, TProperty> : IIncludableQueryable<TEntity, TProperty>
    {
        private readonly IQueryable<TEntity> inner;
        public StubIncludable(IQueryable<TEntity> inner) => this.inner = inner;
        public Type ElementType => this.inner.ElementType;
        public Expression Expression => this.inner.Expression;
        public IQueryProvider Provider => this.inner.Provider;
        public IEnumerator<TEntity> GetEnumerator() => this.inner.GetEnumerator();
        IEnumerator IEnumerable.GetEnumerator() => this.inner.GetEnumerator();
    }

    public static class EntityFrameworkQueryableExtensions
    {
        public static readonly List<string> RecordedBodies = new List<string>();

        public static IQueryable<TEntity> EmptyQuery<TEntity>() => Array.Empty<TEntity>().AsQueryable();

        public static DbSet<TEntity> EmptyDbSet<TEntity>() where TEntity : class => new StubDbSet<TEntity>();

        private static void Record(LambdaExpression expression)
        {
            if (expression.Body is MemberExpression member)
            {
                RecordedBodies.Add(expression.Body.NodeType.ToString() + ":" + member.Member.Name);
            }
            else
            {
                RecordedBodies.Add(expression.Body.NodeType.ToString() + ":" + expression.Body.GetType().Name);
            }
        }

        public static IIncludableQueryable<TEntity, TProperty> Include<TEntity, TProperty>(
            this IQueryable<TEntity> source,
            Expression<Func<TEntity, TProperty>> navigationPropertyPath) where TEntity : class
        {
            Record(navigationPropertyPath);
            return new StubIncludable<TEntity, TProperty>(source);
        }

        public static IIncludableQueryable<TEntity, TProperty> ThenInclude<TEntity, TPreviousProperty, TProperty>(
            this IIncludableQueryable<TEntity, IEnumerable<TPreviousProperty>> source,
            Expression<Func<TPreviousProperty, TProperty>> navigationPropertyPath) where TEntity : class
        {
            Record(navigationPropertyPath);
            return new StubIncludable<TEntity, TProperty>(source);
        }

        public static IIncludableQueryable<TEntity, TProperty> ThenInclude<TEntity, TPreviousProperty, TProperty>(
            this IIncludableQueryable<TEntity, TPreviousProperty> source,
            Expression<Func<TPreviousProperty, TProperty>> navigationPropertyPath) where TEntity : class
        {
            Record(navigationPropertyPath);
            return new StubIncludable<TEntity, TProperty>(source);
        }
    }
}
`

        private func LoadProject(
            source string,
            assemblyName string,
            nullable NullableContextOptions,
            extraReferences IReadOnlyList[MetadataReference]
        ) LoadedCSharpProject {
            let tree = CSharpSyntaxTree.ParseText(
                source,
                CSharpParseOptions.Default.WithLanguageVersion(LanguageVersion.Preview),
                path: assemblyName + ".cs"
            )
            let references = CSharpProjectLoader.RuntimeReferences().Concat(extraReferences).ToArray()
            let compilation = CSharpCompilation.Create(
                assemblyName,
                []SyntaxTree{tree},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, nullableContextOptions: nullable)
            )
            let errors = compilation
                .GetDiagnostics()
                .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                .ToArray()
            Assert.True(
                errors.Length == 0,
                "Test C# fixture must compile cleanly:\n" +
                    string.Join("\n", errors.Select((d Diagnostic) -> d.ToString()))
            )
            let document = LoadedDocument(tree.FilePath, tree, compilation.GetSemanticModel(tree))
            return LoadedCSharpProject(compilation, ImmutableArray.Create(document), ImmutableArray[Diagnostic].Empty)
        }

        private func CompileVerifyAndRun(
            printedSources IReadOnlyList[string],
            driverSource string,
            referencePaths IReadOnlyList[string],
            expectedOutput string
        ) {
            let compiler string? = LocalFunctionHoistTranslationTests.FindCompiler()
            Assert.True(compiler != nil, "gsc.dll must be built before running this test.")
            let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6353-ef-e2e", Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(workDir)
            try {
                let args = List[string]{compiler!!, "/target:exe"}
                let dllPath = Path.Combine(workDir, "Snippet.dll")
                args.Add("/out:$dllPath")
                let copiedRefs = List[string]()
                for referencePath in referencePaths {
                    let copied = Path.Combine(workDir, Path.GetFileName(referencePath))
                    File.Copy(referencePath, copied, overwrite: true)
                    args.Add("/r:$copied")
                    copiedRefs.Add(copied)
                }
                for var i = 0; i < printedSources.Count; i++ {
                    let gsPath = Path.Combine(workDir, "Snippet_$i.gs")
                    File.WriteAllText(gsPath, printedSources[i])
                    args.Add(gsPath)
                }
                let mainPath = Path.Combine(workDir, "Main.gs")
                File.WriteAllText(mainPath, driverSource + Environment.NewLine)
                args.Add(mainPath)

                let compile = ProcessRunner.Run("dotnet", args.ToArray(), timeout: TimeSpan.FromSeconds(60))
                let combinedPrinted = string.Join("\n---\n", printedSources)
                Assert.False(compile.TimedOut, "gsc timed out:\n" + compile.Output)
                Assert.True(
                    compile.ExitCode == 0 && !compile.Output.Contains("error", StringComparison.OrdinalIgnoreCase),
                    "gsc must compile the translated snippet. Output:\n" +
                        compile.Output +
                        "\n\nTranslated G#:\n" +
                        combinedPrinted
                )
                Assert.True(
                    !compile.Output.Contains("GS0536", StringComparison.Ordinal),
                    "gsc must not report GS0536 redundant assertions. Output:\n" +
                        compile.Output +
                        "\n\nTranslated G#:\n" +
                        combinedPrinted
                )

                let repoRoot = GsharpTestProjectRunner.FindRepoRootAbove(AppContext.BaseDirectory) ??
                    GsharpTestProjectRunner.FindRepoRoot()
                if repoRoot != nil {
                    let runner = IlVerifyRunner(repoRoot)
                    let verify = runner.Verify(dllPath, copiedRefs)
                    if verify.Status != IlVerifyStatus.Skipped && verify.Status != IlVerifyStatus.Unavailable {
                        Assert.True(
                            verify.Status == IlVerifyStatus.Passed,
                            "ILVerify must pass. Output:\n" + verify.Output + "\n\nTranslated G#:\n" + combinedPrinted
                        )
                    }
                }

                let run = ProcessRunner.Run("dotnet", []string{dllPath}, timeout: TimeSpan.FromSeconds(60))
                Assert.False(run.TimedOut, "Translated program timed out:\n" + run.Output)
                Assert.True(run.ExitCode == 0, "Translated program must exit 0. Output:\n" + run.Output)
                Assert.Equal(expectedOutput + Environment.NewLine, run.Stdout)
            } finally {
                try {
                    Directory.Delete(workDir, recursive: true)
                } catch (IOException) {
                    /* The test result does not depend on removing its build output. */
                } catch (UnauthorizedAccessException) {
                    /* Keep the test result if permissions prevent removing its files. */
                }
            }
        }
    }
}
