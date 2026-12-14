// <copyright file="Issue6422OahuNightlyTests.gs" company="GSharp">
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
import System.Text
import Xunit

/// Issue #6422: regression coverage for oblivious EF entity selector lambdas
/// flowing into fixed non-null dependency sinks (`Oahu.Data` -> `Oahu.Foundation`)
/// while preserving nullable inference for promotable, null-filtered, and
/// nullable-annotated sinks.
open class Issue6422OahuNightlyTests {
    @Fact
    func EfEntitySelector_FlowingToFixedNonNullDependencySinks_CompilesVerifiesAndRuns() {
        let foundationSource = `using System;
using System.Collections.Generic;
using System.Linq;

namespace Foundation6422
{
    public static class ExString
    {
        public static string FirstEtAl(this IEnumerable<string> values, string separator = "; ")
        {
            if (values is null) return null;
            var list = values.ToList();
            if (list.Count == 0) return null;
            return list.Count > 1 ? $"{list[0]}{separator}..." : list[0];
        }

        public static string Combine(this IEnumerable<string> values, string separator = "; ")
        {
            if (values is null) return null;
            return string.Join(separator, values);
        }

        public static string TakeList(List<string> items) => string.Join("|", items);

        public static IEnumerable<T> Build<T>(params Func<T>[] selectors)
        {
            foreach (var selector in selectors)
            {
                yield return selector();
            }
        }

        public static T Identity<T>(T value) => value;

        public static IEnumerable<T> Strict<T>(IEnumerable<T> values) where T : notnull => values;
    }
}
`
        let dataSource = `using System;
using System.Collections.Generic;
using System.Linq;
using Foundation6422;

namespace Microsoft.EntityFrameworkCore
{
    public abstract class DbContext { }
    public abstract class DbSet<TEntity> : IQueryable<TEntity> where TEntity : class
    {
        public abstract Type ElementType { get; }
        public abstract System.Linq.Expressions.Expression Expression { get; }
        public abstract IQueryProvider Provider { get; }
        public abstract IEnumerator<TEntity> GetEnumerator();
        System.Collections.IEnumerator System.Collections.IEnumerable.GetEnumerator() => GetEnumerator();
    }
}

namespace Data6422
{
    using Microsoft.EntityFrameworkCore;

    public class Author
    {
        public string Name { get; set; }
    }

    public class Genre
    {
        public string Name { get; set; }
    }

    public class Rung
    {
        public Genre Genre { get; set; }
    }

    public class Book
    {
        public ICollection<Author> Authors { get; } = new List<Author>();
        public ICollection<Rung> Rungs { get; } = new List<Rung>();

        public string Author => Authors?.Select(a => a.Name).FirstEtAl();
        public string MultiAuthors => Authors?.Select(a => a.Name).Combine();
        public string LadderText => Rungs.Select(r => r.Genre.Name).Combine(" - ");
        public string StaticArg => ExString.FirstEtAl(Authors.Select(a => a.Name));
        public string DistinctChain => Authors.Select(a => a.Name).Distinct().FirstEtAl();
        public string ListChain => ExString.TakeList(Authors.Select(a => a.Name).ToList());
        public string CtorChain => ExString.TakeList(new List<string>(Authors.Select(a => a.Name)));
        public string CondChain => Authors.Select(a => a.Name)?.FirstEtAl();
        public string ParenthesizedSelector => Authors.Select((a => a.Name)).FirstEtAl();
        public string ExpandedParamsSelector => ExString.Build(() => Authors.First().Name).FirstEtAl();
        public string StrictConstrainedChain => string.Join(",", ExString.Strict(Authors.Select(a => a.Name)));
    }

    public class BooksDbContext : DbContext
    {
        public DbSet<Author> Authors { get; set; }
        public DbSet<Genre> Genres { get; set; }
        public DbSet<Rung> Rungs { get; set; }
        public DbSet<Book> Books { get; set; }
    }

    public static class Runner
    {
        public static string Run()
        {
            var book = new Book();
            book.Authors.Add(new Author { Name = "Ada" });
            book.Authors.Add(new Author { Name = "Grace" });
            book.Rungs.Add(new Rung { Genre = new Genre { Name = "SciFi" } });
            book.Rungs.Add(new Rung { Genre = new Genre { Name = "Classic" } });
            return string.Join(
                "/",
                book.Author,
                book.MultiAuthors,
                book.LadderText,
                book.StaticArg,
                book.DistinctChain,
                book.ListChain,
                book.CtorChain,
                book.CondChain,
                book.ParenthesizedSelector,
                book.ExpandedParamsSelector,
                book.StrictConstrainedChain
            );
        }
    }
}
`
        let foundationProject = LoadProject(foundationSource, "Foundation6422", NullableContextOptions.Disable, nil)
        let foundationDoc = Assert.Single(foundationProject.Documents)
        let foundationCtx = TranslationContext(
            foundationProject.Compilation,
            foundationDoc.SemanticModel,
            foundationDoc.FilePath
        )
        let foundationPrinted = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(foundationDoc, foundationCtx)
        )
        Assert.DoesNotContain(
            foundationCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )

        let foundationRef = EmitPeReference(foundationProject)
        let dataProject = LoadProject(
            dataSource,
            "Data6422",
            NullableContextOptions.Disable,
            []MetadataReference{foundationRef}
        )
        let dataDoc = Assert.Single(dataProject.Documents)
        let dataCtx = TranslationContext(
            dataProject.Compilation,
            dataDoc.SemanticModel,
            dataDoc.FilePath,
            siblingCompilations: []CSharpCompilation{foundationProject.Compilation}
        )
        let dataPrinted = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(dataDoc, dataCtx))
        Assert.DoesNotContain(
            dataCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        Assert.Contains("a.Name!!", dataPrinted, StringComparison.Ordinal)
        Assert.Contains("r.Genre!!.Name!!", dataPrinted, StringComparison.Ordinal)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6422-e2e", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let foundationGs = Path.Combine(workDir, "Foundation6422.gs")
            let foundationDll = Path.Combine(workDir, "Foundation6422.dll")
            let dataGs = Path.Combine(workDir, "Data6422.gs")
            let dataDll = Path.Combine(workDir, "Data6422.dll")
            File.WriteAllText(foundationGs, foundationPrinted)
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    LiteralConstructionRuntimeParity.FindCompiler(),
                    "/target:library",
                    "/targetframework:net10.0",
                    "/assemblyname:Foundation6422",
                    "/out:" + foundationDll,
                    foundationGs
                },
                foundationPrinted
            )
            let foundationVerified = IlVerifyRunner().Verify(foundationDll)
            Assert.True(foundationVerified.Status == IlVerifyStatus.Passed, foundationVerified.Output)
            Assert.Empty(foundationVerified.Errors)

            let appSource = dataPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            File.WriteAllText(dataGs, appSource)
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    LiteralConstructionRuntimeParity.FindCompiler(),
                    "/target:exe",
                    "/targetframework:net10.0",
                    "/assemblyname:Data6422",
                    "/reference:" + foundationDll,
                    "/out:" + dataDll,
                    dataGs
                },
                appSource
            )
            let dataVerified = IlVerifyRunner().Verify(dataDll)
            Assert.True(dataVerified.Status == IlVerifyStatus.Passed, dataVerified.Output)
            Assert.Empty(dataVerified.Errors)

            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{dataDll}, appSource))
                .Trim()
            Assert.Equal(
                "Ada; .../Ada; Grace/SciFi - Classic/Ada; .../Ada; .../Ada|Grace/Ada|Grace/Ada; .../Ada; .../Ada/Ada,Grace",
                output
            )
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func EfEntitySelector_PromotableNullFilteredAndAnnotatedSinks_StayUnassertedAndPreserveNull() {
        let source = `using System;
using System.Collections.Generic;
using System.Linq;

namespace Microsoft.EntityFrameworkCore
{
    public abstract class DbContext { }
    public abstract class DbSet<TEntity> : IQueryable<TEntity> where TEntity : class
    {
        public abstract Type ElementType { get; }
        public abstract System.Linq.Expressions.Expression Expression { get; }
        public abstract IQueryProvider Provider { get; }
        public abstract IEnumerator<TEntity> GetEnumerator();
        System.Collections.IEnumerator System.Collections.IEnumerable.GetEnumerator() => GetEnumerator();
    }
}

namespace Data6422Positive
{
    using Microsoft.EntityFrameworkCore;

    public class Author
    {
        public string Name { get; set; }
    }

    public class Book
    {
        public ICollection<Author> Authors { get; } = new List<Author>();

        public List<string> ReadNames() => Authors.Select(a => a.Name).ToList();

        public string[] FilteredNames() =>
            Authors?.Select(a => a.Name).Where(n => !string.IsNullOrWhiteSpace(n)).ToArray() ?? Array.Empty<string>();

        public string JoinedNames() => string.Join(",", Authors.Select(a => a.Name));

        public static T Identity<T>(T value) => value;

        public string IdentityJoinedNames() => string.Join(",", Identity(Authors.Select(a => a.Name)));

        public string IdentityLocalJoinedNames()
        {
            var seq = Identity(Authors.Select(a => a.Name));
            return string.Join(",", seq);
        }
    }

    public class BooksDbContext : DbContext
    {
        public DbSet<Author> Authors { get; set; }
        public DbSet<Book> Books { get; set; }
    }

    public static class Runner
    {
        public static string Run()
        {
            var book = new Book();
            book.Authors.Add(new Author { Name = null });
            book.Authors.Add(new Author { Name = "Ada" });
            var names = book.ReadNames();
            var filtered = book.FilteredNames();
            var joined = book.JoinedNames();
            var identityJoined = book.IdentityJoinedNames();
            var identityLocalJoined = book.IdentityLocalJoinedNames();
            return $"{names.Count}:{(names[0] == null ? "nil" : names[0])}|{filtered.Length}:{filtered[0]}|{joined}|{identityJoined}|{identityLocalJoined}";
        }
    }
}
`
        let project = LoadProject(source, "Data6422Positive", NullableContextOptions.Disable, nil)
        let doc = Assert.Single(project.Documents)
        let ctx = TranslationContext(project.Compilation, doc.SemanticModel, doc.FilePath)
        let printed = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(doc, ctx))
        Assert.DoesNotContain(
            ctx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        Assert.DoesNotContain("a.Name!!", printed, StringComparison.Ordinal)
        Assert.Contains("func ReadNames() List[string?]", printed, StringComparison.Ordinal)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6422-pos", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let gsPath = Path.Combine(workDir, "Data6422Positive.gs")
            let dllPath = Path.Combine(workDir, "Data6422Positive.dll")
            let appSource = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            File.WriteAllText(gsPath, appSource)
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    LiteralConstructionRuntimeParity.FindCompiler(),
                    "/target:exe",
                    "/targetframework:net10.0",
                    "/assemblyname:Data6422Positive",
                    "/out:" + dllPath,
                    gsPath
                },
                appSource
            )
            let verified = IlVerifyRunner().Verify(dllPath)
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)

            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{dllPath}, appSource))
                .Trim()
            Assert.Equal("2:nil|1:Ada|,Ada|,Ada|,Ada", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func Round2ReviewRegressions_StaticWhereNestedConstraintOwnerGenericAndAnnotatedClassConstraint_CompileVerifyAndRun() {
        let libSource = `#nullable enable
using System.Collections.Generic;
using System.Linq;

namespace Lib6422R2
{
    public static class Consumer<T>
    {
        public static string Consume(IEnumerable<T> values) => string.Join("|", values);
    }

    public static class Extensions
    {
        public static IEnumerable<T> Strict<T>(IEnumerable<T> values) where T : notnull => values;

        public static string StrictContainer<T>(T value) where T : IEnumerable<string> => string.Join("-", value);

        public static string CombineNullable<T>(this IEnumerable<T?> values) where T : class
            => string.Join(",", values.Select(v => v == null ? "nil" : v.ToString()));
    }
}
`
        let appSourceCs = `using System;
using System.Collections.Generic;
using System.Linq;
using Lib6422R2;

namespace Microsoft.EntityFrameworkCore
{
    public abstract class DbContext { }
    public abstract class DbSet<TEntity> : IQueryable<TEntity> where TEntity : class
    {
        public abstract Type ElementType { get; }
        public abstract System.Linq.Expressions.Expression Expression { get; }
        public abstract IQueryProvider Provider { get; }
        public abstract IEnumerator<TEntity> GetEnumerator();
        System.Collections.IEnumerator System.Collections.IEnumerable.GetEnumerator() => GetEnumerator();
    }
}

namespace Data6422R2
{
    using Microsoft.EntityFrameworkCore;

    public class Author
    {
        public string Name { get; set; }
    }

    public class Book
    {
        public ICollection<Author> Authors { get; } = new List<Author>();

        public string StaticWhereStrict =>
            string.Join(",", Extensions.Strict(Enumerable.Where(Authors.Select(a => a.Name), n => n != null)));

        public string NestedConstraint =>
            Extensions.StrictContainer(Authors.Select(a => a.Name));

        public string OwnerGenericConsume =>
            Consumer<string>.Consume(Authors.Select(a => a.Name));

        public string AnnotatedClassCombine =>
            Authors.Select(a => a.Name).CombineNullable();
    }

    public class BooksDbContext : DbContext
    {
        public DbSet<Author> Authors { get; set; }
        public DbSet<Book> Books { get; set; }
    }

    public static class Runner
    {
        public static string Run()
        {
            var withNull = new Book();
            withNull.Authors.Add(new Author { Name = null });
            withNull.Authors.Add(new Author { Name = "Ada" });

            var nonNull = new Book();
            nonNull.Authors.Add(new Author { Name = "Ada" });
            nonNull.Authors.Add(new Author { Name = "Grace" });

            return string.Join(
                "/",
                withNull.StaticWhereStrict,
                nonNull.NestedConstraint,
                nonNull.OwnerGenericConsume,
                withNull.AnnotatedClassCombine
            );
        }
    }
}
`
        let libProject = LoadProject(libSource, "Lib6422R2", NullableContextOptions.Enable, nil)
        let libDoc = Assert.Single(libProject.Documents)
        let libCtx = TranslationContext(libProject.Compilation, libDoc.SemanticModel, libDoc.FilePath)
        let libPrinted = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(libDoc, libCtx))
        Assert.DoesNotContain(
            libCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )

        let libRef = EmitPeReference(libProject)
        let appProject = LoadProject(
            appSourceCs,
            "Data6422R2",
            NullableContextOptions.Disable,
            []MetadataReference{libRef}
        )
        let appDoc = Assert.Single(appProject.Documents)
        let appCtx = TranslationContext(
            appProject.Compilation,
            appDoc.SemanticModel,
            appDoc.FilePath,
            siblingCompilations: []CSharpCompilation{libProject.Compilation}
        )
        let appPrinted = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(appDoc, appCtx))
        Assert.DoesNotContain(
            appCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6422-r2", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let libGs = Path.Combine(workDir, "Lib6422R2.gs")
            let libDll = Path.Combine(workDir, "Lib6422R2.dll")
            let appGs = Path.Combine(workDir, "Data6422R2.gs")
            let appDll = Path.Combine(workDir, "Data6422R2.dll")
            File.WriteAllText(libGs, libPrinted)
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    LiteralConstructionRuntimeParity.FindCompiler(),
                    "/target:library",
                    "/targetframework:net10.0",
                    "/assemblyname:Lib6422R2",
                    "/out:" + libDll,
                    libGs
                },
                libPrinted
            )
            let libVerified = IlVerifyRunner().Verify(libDll)
            Assert.True(libVerified.Status == IlVerifyStatus.Passed, libVerified.Output)
            Assert.Empty(libVerified.Errors)

            let fullAppSource = appPrinted +
                Environment.NewLine +
                "Console.WriteLine(Runner.Run())" +
                Environment.NewLine
            File.WriteAllText(appGs, fullAppSource)
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    LiteralConstructionRuntimeParity.FindCompiler(),
                    "/target:exe",
                    "/targetframework:net10.0",
                    "/assemblyname:Data6422R2",
                    "/reference:" + libDll,
                    "/out:" + appDll,
                    appGs
                },
                fullAppSource
            )
            let appVerified = IlVerifyRunner().Verify(appDll)
            Assert.True(appVerified.Status == IlVerifyStatus.Passed, appVerified.Output)
            Assert.Empty(appVerified.Errors)

            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullAppSource))
                .Trim()
            Assert.Equal("Ada/Ada-Grace/Ada|Grace/nil,Ada", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func Round3ReviewRegressions_FactoryReceiverAndConstraintEnvironment_CompileVerifyAndRun() {
        let libSource = `#nullable enable
using System.Collections.Generic;
using System.Linq;

namespace Lib6422R3
{
    public class Consumer<T>
    {
        public Consumer(IEnumerable<T>? initial = null) { }

        public string Consume(IEnumerable<T> values)
            => string.Join(",", values.Select(v => v == null ? "nil" : v.ToString()));

        public U Identity<U>(U values) where U : IEnumerable<T> => values;
    }

    public sealed class Derived<A, B> : Consumer<B>
    {
        public Derived(IEnumerable<A>? first = null, IEnumerable<B>? second = null) : base(second) { }
    }

    public static class Helpers
    {
        public static int CountNulls<S, E>(S values, IEnumerable<E> hint) where S : IEnumerable<E>
        {
            IEnumerable<E> seq = values;
            return seq.Count(v => v == null);
        }
    }
}
`
        let appSourceCs = `using System;
using System.Collections.Generic;
using System.Linq;
using Lib6422R3;

namespace Microsoft.EntityFrameworkCore
{
    public abstract class DbContext { }
    public abstract class DbSet<TEntity> : IQueryable<TEntity> where TEntity : class
    {
        public abstract Type ElementType { get; }
        public abstract System.Linq.Expressions.Expression Expression { get; }
        public abstract IQueryProvider Provider { get; }
        public abstract IEnumerator<TEntity> GetEnumerator();
        System.Collections.IEnumerator System.Collections.IEnumerable.GetEnumerator() => GetEnumerator();
    }
}

namespace Data6422R3
{
    using Microsoft.EntityFrameworkCore;

    public class Author
    {
        public string Name { get; set; }
    }

    public class Book
    {
        public ICollection<Author> Authors { get; } = new List<Author>();

        private static Consumer<string> GetConsumer() => new Consumer<string>(new string[] { null });

        public string FactoryReceiverConsume =>
            GetConsumer().Consume(Authors.Select(a => a.Name));

        public int SiblingHintCountNulls()
        {
            var hint = new List<string> { null };
            return Helpers.CountNulls(Authors.Select(a => a.Name), hint);
        }

        public string ReceiverConstrainedIdentity =>
            string.Join(",", GetConsumer().Identity(Authors.Select(a => a.Name)).Select(v => v ?? "nil"));

        private static Derived<int, string> GetPromotedDerived() =>
            new Derived<int, string>(new int[] { 1 }, new string[] { null });

        private static Derived<string, string> GetFirstOnlyNullableDerived() =>
            new Derived<string, string>(new string[] { null }, new string[] { "ok" });

        public string PromotedDerivedConsume =>
            GetPromotedDerived().Consume(Authors.Select(a => a.Name));

        public string FirstOnlyNullableDerivedConsume =>
            GetFirstOnlyNullableDerived().Consume(Authors.Select(a => a.Name));
    }

    public class BooksDbContext : DbContext
    {
        public DbSet<Author> Authors { get; set; }
        public DbSet<Book> Books { get; set; }
    }

    public static class Runner
    {
        public static string Run()
        {
            var book = new Book();
            book.Authors.Add(new Author { Name = null });
            book.Authors.Add(new Author { Name = "Ada" });

            var nonNull = new Book();
            nonNull.Authors.Add(new Author { Name = "Ada" });
            nonNull.Authors.Add(new Author { Name = "Grace" });
            return $"{book.FactoryReceiverConsume}/{book.SiblingHintCountNulls()}/{book.ReceiverConstrainedIdentity}/{book.PromotedDerivedConsume}/{nonNull.FirstOnlyNullableDerivedConsume}";
        }
    }
}
`
        let libProject = LoadProject(libSource, "Lib6422R3", NullableContextOptions.Enable, nil)
        let libDoc = Assert.Single(libProject.Documents)
        let libCtx = TranslationContext(libProject.Compilation, libDoc.SemanticModel, libDoc.FilePath)
        let libPrinted = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(libDoc, libCtx))
        Assert.DoesNotContain(
            libCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )

        let libRef = EmitPeReference(libProject)
        let appProject = LoadProject(
            appSourceCs,
            "Data6422R3",
            NullableContextOptions.Disable,
            []MetadataReference{libRef}
        )
        let appDoc = Assert.Single(appProject.Documents)
        let appCtx = TranslationContext(
            appProject.Compilation,
            appDoc.SemanticModel,
            appDoc.FilePath,
            siblingCompilations: []CSharpCompilation{libProject.Compilation}
        )
        let appPrinted = GSharpPrinter.Print(CSharpToGSharpTranslator().TranslateDocument(appDoc, appCtx))
        Assert.DoesNotContain(
            appCtx.Diagnostics,
            (d TranslationDiagnostic) -> d.Severity == TranslationSeverity.Unsupported
        )
        Assert.Contains("func GetConsumer() Consumer[string?]", appPrinted, StringComparison.Ordinal)
        Assert.Contains("func GetPromotedDerived() Derived[int32, string?]", appPrinted, StringComparison.Ordinal)
        Assert.Contains(
            "func GetFirstOnlyNullableDerived() Derived[string?, string]",
            appPrinted,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "prop PromotedDerivedConsume string? -> GetPromotedDerived().Consume(Authors!!.Select((a Author) -> a.Name))",
            appPrinted,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "prop FirstOnlyNullableDerivedConsume string? -> GetFirstOnlyNullableDerived().Consume(Authors!!.Select((a Author) -> a.Name!!))",
            appPrinted,
            StringComparison.Ordinal
        )

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6422-r3", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let libGs = Path.Combine(workDir, "Lib6422R3.gs")
            let libDll = Path.Combine(workDir, "Lib6422R3.dll")
            let appGs = Path.Combine(workDir, "Data6422R3.gs")
            let appDll = Path.Combine(workDir, "Data6422R3.dll")
            File.WriteAllText(libGs, libPrinted)
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    LiteralConstructionRuntimeParity.FindCompiler(),
                    "/target:library",
                    "/targetframework:net10.0",
                    "/assemblyname:Lib6422R3",
                    "/out:" + libDll,
                    libGs
                },
                libPrinted
            )
            let libVerified = IlVerifyRunner().Verify(libDll)
            Assert.True(libVerified.Status == IlVerifyStatus.Passed, libVerified.Output)
            Assert.Empty(libVerified.Errors)

            let fullAppSource = appPrinted +
                Environment.NewLine +
                "Console.WriteLine(Runner.Run())" +
                Environment.NewLine
            File.WriteAllText(appGs, fullAppSource)
            LiteralConstructionRuntimeParity.RunDotnet(
                []string{
                    LiteralConstructionRuntimeParity.FindCompiler(),
                    "/target:exe",
                    "/targetframework:net10.0",
                    "/assemblyname:Data6422R3",
                    "/reference:" + libDll,
                    "/out:" + appDll,
                    appGs
                },
                fullAppSource
            )
            let appVerified = IlVerifyRunner().Verify(appDll)
            Assert.True(appVerified.Status == IlVerifyStatus.Passed, appVerified.Output)
            Assert.Empty(appVerified.Errors)

            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullAppSource))
                .Trim()
            Assert.Equal("nil,Ada/1/nil,Ada/nil,Ada/Ada,Grace", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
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
    }
}
