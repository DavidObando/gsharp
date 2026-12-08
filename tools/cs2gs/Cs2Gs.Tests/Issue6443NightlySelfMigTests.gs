// <copyright file="Issue6443NightlySelfMigTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Pipeline
import Cs2Gs.ProjectLoading
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Text
import Xunit

/// Issue #6443: regression coverage for target-slot position projection in
/// `TryBridgeNonNullMetadataArrayToWidenedArrayTarget` and
/// `TryBridgeImmutableArrayToNullableElement`, plus empty baseline validation.
@Collection("IlVerifyPipeline")
open class Issue6443NightlySelfMigTests {
    @Fact
    func TupleReturn_WithWidenedFirstElement_DoesNotBridgeNonWidenedListOrArraySecondElement() {
        const depSource = `#nullable enable
using System.Collections.Generic;

namespace Dep6443
{
    public sealed class Expr
    {
        public string Text { get; }
        public Expr? Next { get; }
        public Expr(string text, Expr? next = null)
        {
            Text = text;
            Next = next;
        }
    }

    public sealed class Stmt
    {
        public string Text { get; }
        public Stmt(string text) => Text = text;
    }

    public static class ExternalMeta
    {
        public static List<Stmt> GetStatements() => new List<Stmt> { new Stmt("meta") };
        public static Stmt[] GetStatementArray() => new Stmt[] { new Stmt("arr") };
    }
}
`
        const appSource = `using System;
using System.Collections.Generic;
using Dep6443;

namespace App6443
{
    public static class Runner
    {
        private static (Expr Value, List<Stmt> Statements) TranslateLocalList(
            Expr holder,
            Func<Expr> translateValue = null)
        {
            var statements = new List<Stmt>();
            statements.Add(new Stmt("local"));
            Expr value = translateValue != null ? translateValue() : holder?.Next;
            return (value, statements);
        }

        private static (Expr Value, List<Stmt> Statements) TranslateMetadataList(Expr holder)
        {
            Expr value = holder?.Next;
            return (value, ExternalMeta.GetStatements());
        }

        private static (Expr Value, Stmt[] Statements) TranslateMetadataArray(Expr holder)
        {
            Expr value = holder?.Next;
            return (value, ExternalMeta.GetStatementArray());
        }

        private static (Expr Value, List<Stmt> Statements) TranslateConditionalElement(Expr holder, bool useMeta)
        {
            var statements = new List<Stmt>();
            statements.Add(new Stmt("local"));
            Expr value = holder?.Next;
            return (value, useMeta ? ExternalMeta.GetStatements() : statements);
        }

        private static string RunLocalTuple(Expr holder)
        {
            (Expr Value, List<Stmt> Statements) pair = (holder?.Next, ExternalMeta.GetStatements());
            return (pair.Value == null ? "nil" : pair.Value.Text) + ":" + pair.Statements[0].Text;
        }

        public static string Run()
        {
            var present = new Expr("p", new Expr("ok", null));
            var a = TranslateLocalList(null);
            var b = TranslateMetadataList(present);
            var c = TranslateMetadataArray(null);
            var d = TranslateConditionalElement(null, true);
            return (a.Value == null ? "nil" : a.Value.Text) + ":" + a.Statements[0].Text + "|" +
                (b.Value == null ? "nil" : b.Value.Text) + ":" + b.Statements[0].Text + "|" +
                (c.Value == null ? "nil" : c.Value.Text) + ":" + c.Statements[0].Text + "|" +
                (d.Value == null ? "nil" : d.Value.Text) + ":" + d.Statements[0].Text + "|" +
                RunLocalTuple(null);
        }
    }
}
`
        let workDir = Path.Combine(
            AppContext.BaseDirectory,
            "issue-6443-tuple-nonwidened",
            Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(workDir)
        try {
            let depDll = Path.Combine(workDir, "Dep6443.dll")
            EmitCSharpAssembly(depSource, "Dep6443", depDll, NullableContextOptions.Enable)
            let depRef = MetadataReference.CreateFromFile(depDll)
            let project = LoadProject(appSource, "App6443", NullableContextOptions.Disable, []MetadataReference{depRef})
            let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})

            Assert.DoesNotContain("Unsafe.As[List[Stmt?]]", printed, StringComparison.Ordinal)
            Assert.DoesNotContain("Unsafe.As[[]Stmt?]", printed, StringComparison.Ordinal)

            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "App6443", fullApp, []string{depDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{depDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("nil:local|ok:meta|nil:arr|nil:meta|nil:meta", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func TupleReturn_WithWidenedSecondElementContainer_BridgesMetadataListAndArrayCleanly() {
        const depSource = `#nullable enable
using System.Collections.Generic;

namespace Dep6443Pos
{
    public static class ExternalMeta
    {
        public static List<string> GetNames() => new List<string> { "meta" };
        public static string[] GetNameArray() => new string[] { "arr" };
    }
}
`
        const appSource = `using System;
using System.Collections.Generic;
using Dep6443Pos;

namespace App6443Pos
{
    public static class Runner
    {
        private static (string Label, List<string> Names) GetPairList(bool withNull)
        {
            if (withNull)
            {
                return (null, new List<string> { null });
            }

            return ("ok", ExternalMeta.GetNames());
        }

        private static (string Label, List<string> Names) GetNullableOuterPairList(int mode)
        {
            if (mode == 0)
            {
                return (null, null);
            }

            if (mode == 1)
            {
                return ("w", new List<string> { null });
            }

            return ("ok", ExternalMeta.GetNames());
        }

        private static (string Label, string[] Names) GetPairArray(bool withNull)
        {
            if (withNull)
            {
                return (null, new string[] { null });
            }

            return ("ok", ExternalMeta.GetNameArray());
        }

        public static string Run()
        {
            var a = GetPairList(true);
            var b = GetPairList(false);
            var c = GetNullableOuterPairList(0);
            var d = GetNullableOuterPairList(2);
            var e = GetPairArray(true);
            var f = GetPairArray(false);
            return (a.Names[0] == null ? "nil" : a.Names[0]) + "|" +
                b.Names[0] + "|" +
                (c.Names == null ? "outer-nil" : "non-nil") + "|" +
                d.Names[0] + "|" +
                (e.Names[0] == null ? "nil" : e.Names[0]) + "|" +
                f.Names[0];
        }
    }
}
`
        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6443-tuple-widened", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let depDll = Path.Combine(workDir, "Dep6443Pos.dll")
            EmitCSharpAssembly(depSource, "Dep6443Pos", depDll, NullableContextOptions.Enable)
            let depRef = MetadataReference.CreateFromFile(depDll)
            let project = LoadProject(
                appSource,
                "App6443Pos",
                NullableContextOptions.Disable,
                []MetadataReference{depRef}
            )
            let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})

            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "App6443Pos", fullApp, []string{depDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{depDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("nil|meta|outer-nil|meta|nil|arr", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func NestedTuplesAndAsyncAndIteratorEnvelopes_ProjectSlotPositionsCleanly() {
        const depSource = `#nullable enable
using System.Collections.Generic;
using System.Collections.Immutable;

namespace Dep6443Nested
{
    public static class ExternalMeta
    {
        public static List<string> GetNames() => new List<string> { "meta" };
        public static ImmutableArray<string> GetImmutableNames() => ImmutableArray.Create("imm");
    }

    public sealed class Holder
    {
        public string? Name { get; }
        public List<string>? MaybeList { get; }
        public Holder(string? name, List<string>? maybeList = null)
        {
            Name = name;
            MaybeList = maybeList;
        }
    }
}
`
        const appSource = `using System;
using System.Collections.Generic;
using System.Collections.Immutable;
using System.Threading.Tasks;
using Dep6443Nested;

namespace App6443Nested
{
    public static class Runner
    {
        private static (string Outer, (string Inner, List<string> Items) Nested) NestedNonWidened(Holder holder)
        {
            string o = holder?.Name;
            string i = holder?.Name;
            return (o, (i, ExternalMeta.GetNames()));
        }

        private static (string Outer, (string Inner, List<string> Items) Nested) NestedWidened(bool withNull)
        {
            if (withNull)
            {
                return (null, (null, new List<string> { null }));
            }

            return ("o", ("i", ExternalMeta.GetNames()));
        }

        private static (string Label, ImmutableArray<string> Items) TupleWithImmutableArray(Holder holder)
        {
            string label = holder?.Name;
            return (label, ExternalMeta.GetImmutableNames());
        }

        private static async Task<List<string>> AsyncNullableOuterList(Holder holder)
        {
            await Task.Yield();
            if (holder == null)
            {
                return holder?.MaybeList;
            }

            return ExternalMeta.GetNames();
        }

        private static async Task<List<string>> AsyncWidenedInnerList(bool withNull)
        {
            await Task.Yield();
            if (withNull)
            {
                return new List<string> { null };
            }

            return ExternalMeta.GetNames();
        }

        private static IEnumerable<List<string>> YieldNullableOuterList(Holder holder)
        {
            if (holder == null)
            {
                yield return holder?.MaybeList;
                yield break;
            }

            yield return ExternalMeta.GetNames();
        }

        private static IEnumerable<List<string>> YieldWidenedInnerList(bool withNull)
        {
            if (withNull)
            {
                yield return new List<string> { null };
                yield break;
            }

            yield return ExternalMeta.GetNames();
        }

        public static string Run()
        {
            var present = new Holder("ok");
            var n1 = NestedNonWidened(null);
            var n2 = NestedWidened(true);
            var n3 = NestedWidened(false);
            var imm = TupleWithImmutableArray(null);
            var a1 = AsyncNullableOuterList(null).GetAwaiter().GetResult();
            var a2 = AsyncNullableOuterList(present).GetAwaiter().GetResult();
            var a3 = AsyncWidenedInnerList(true).GetAwaiter().GetResult();
            var a4 = AsyncWidenedInnerList(false).GetAwaiter().GetResult();
            List<string> y1 = null;
            foreach (var item in YieldNullableOuterList(present))
            {
                y1 = item;
            }

            List<string> y2 = null;
            foreach (var item in YieldWidenedInnerList(false))
            {
                y2 = item;
            }

            return n1.Nested.Items[0] + "|" +
                (n2.Nested.Items[0] == null ? "nil" : n2.Nested.Items[0]) + "|" +
                n3.Nested.Items[0] + "|" +
                imm.Items[0] + "|" +
                (a1 == null ? "nil" : "ok") + "|" +
                a2[0] + "|" +
                (a3[0] == null ? "nil" : a3[0]) + "|" +
                a4[0] + "|" +
                y1[0] + "|" +
                y2[0];
        }
    }
}
`
        let workDir = Path.Combine(
            AppContext.BaseDirectory,
            "issue-6443-nested-envelopes",
            Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(workDir)
        try {
            let depDll = Path.Combine(workDir, "Dep6443Nested.dll")
            EmitCSharpAssembly(depSource, "Dep6443Nested", depDll, NullableContextOptions.Enable)
            let depRef = MetadataReference.CreateFromFile(depDll)
            let project = LoadProject(
                appSource,
                "App6443Nested",
                NullableContextOptions.Disable,
                []MetadataReference{depRef}
            )
            let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})

            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "App6443Nested", fullApp, []string{depDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{depDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("meta|nil|meta|imm|nil|meta|nil|meta|meta|meta", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func ParamsCollection_WithWidenedNestedList_BridgesMetadataListAndSkipsOuterOnlyWidening() {
        const depSource = `#nullable enable
using System.Collections.Generic;

namespace Dep6443Params
{
    public static class ExternalMeta
    {
        public static List<string> GetNames() => new List<string> { "meta" };
    }

    public sealed class Holder
    {
        public List<string>? MaybeList { get; }
        public Holder(List<string>? maybeList = null) => MaybeList = maybeList;
    }
}
`
        const appSource = `using System;
using System.Collections.Generic;
using Dep6443Params;

namespace App6443Params
{
    public static class Runner
    {
        private static string JoinWidened(params ReadOnlySpan<List<string>> items)
        {
            return items[0][0] == null ? "nil" : items[0][0];
        }

        private static string JoinOuterNullableOnly(params ReadOnlySpan<List<string>> items)
        {
            return items[0] == null ? "outer-nil" : items[0][0];
        }

        public static string Run()
        {
            var widenedArr = new List<string>[] { new List<string> { null } };
            Holder missing = null;
            var outerNullableArr = new List<string>[] { missing?.MaybeList };
            var a = JoinWidened(new ReadOnlySpan<List<string>>(widenedArr));
            var b = JoinWidened(ExternalMeta.GetNames());
            var c = JoinOuterNullableOnly(new ReadOnlySpan<List<string>>(outerNullableArr));
            var d = JoinOuterNullableOnly(ExternalMeta.GetNames());
            return a + ":" + b + "|" + c + ":" + d;
        }
    }
}
`
        let workDir = Path.Combine(
            AppContext.BaseDirectory,
            "issue-6443-params-collection",
            Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(workDir)
        try {
            let depDll = Path.Combine(workDir, "Dep6443Params.dll")
            EmitCSharpAssembly(depSource, "Dep6443Params", depDll, NullableContextOptions.Enable)
            let depRef = MetadataReference.CreateFromFile(depDll)
            let project = LoadProject(
                appSource,
                "App6443Params",
                NullableContextOptions.Disable,
                []MetadataReference{depRef}
            )
            let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})

            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "App6443Params", fullApp, []string{depDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{depDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("nil:meta|outer-nil:meta", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func LongTupleMemberAssignment_Item9_ProjectsLogicalIndexToClrRestPosition() {
        const depSource = `#nullable enable
using System.Collections.Generic;

namespace Dep6443LongTuple
{
    public static class ExternalMeta
    {
        public static List<string> GetNames() => new List<string> { "meta" };
    }

    public sealed class Holder
    {
        public string? Name { get; }
        public Holder(string? name = null) => Name = name;
    }
}
`
        const appSource = `using System;
using System.Collections.Generic;
using Dep6443LongTuple;

namespace App6443LongTuple
{
    public static class Runner
    {
        private static string RunWidenedItem9(bool reassign)
        {
            (int, int, int, int, int, int, int, int, (string Label, List<string> Items)) tuple =
                (1, 2, 3, 4, 5, 6, 7, 8, (null, new List<string> { null }));
            if (reassign)
            {
                tuple.Item9 = ("ok", ExternalMeta.GetNames());
            }

            return (tuple.Item9.Label == null ? "nil" : tuple.Item9.Label) + ":" +
                (tuple.Item9.Items[0] == null ? "nil" : tuple.Item9.Items[0]);
        }

        private static string RunNonWidenedItem9(Holder holder)
        {
            (string, int, int, int, int, int, int, int, (string Label, List<string> Items)) tuple =
                (holder?.Name, 2, 3, 4, 5, 6, 7, 8, (holder?.Name, ExternalMeta.GetNames()));
            tuple.Item9 = (holder?.Name, ExternalMeta.GetNames());
            return (tuple.Item9.Label == null ? "nil" : tuple.Item9.Label) + ":" + tuple.Item9.Items[0];
        }

        public static string Run() => RunWidenedItem9(false) + "|" + RunWidenedItem9(true) + "|" + RunNonWidenedItem9(null);
    }
}
`
        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6443-long-tuple", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let depDll = Path.Combine(workDir, "Dep6443LongTuple.dll")
            EmitCSharpAssembly(depSource, "Dep6443LongTuple", depDll, NullableContextOptions.Enable)
            let depRef = MetadataReference.CreateFromFile(depDll)
            let project = LoadProject(
                appSource,
                "App6443LongTuple",
                NullableContextOptions.Disable,
                []MetadataReference{depRef}
            )
            let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})

            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "App6443LongTuple", fullApp, []string{depDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{depDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("nil:nil|ok:meta|nil:meta", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    shared {
        private func EmitCSharpAssembly(
            source string,
            assemblyName string,
            outputPath string,
            nullable NullableContextOptions
        ) {
            let tree = CSharpSyntaxTree.ParseText(source)
            let references = CSharpProjectLoader.RuntimeReferences()
            let compilation = CSharpCompilation.Create(
                assemblyName,
                []SyntaxTree{tree},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, nullableContextOptions: nullable)
            )
            let emit = compilation.Emit(outputPath)
            Assert.True(
                emit.Success,
                "C# emit failed for $assemblyName: " + string.Join(Environment.NewLine, emit.Diagnostics)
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

        private func TranslateSingle(project LoadedCSharpProject, siblings IReadOnlyList[CSharpCompilation]) string {
            let doc = Assert.Single(project.Documents)
            let ctx = TranslationContext(
                project.Compilation,
                doc.SemanticModel,
                doc.FilePath,
                siblingCompilations: siblings,
                repositoryCompilations: siblings
            )
            let unit = CSharpToGSharpTranslator().TranslateDocument(doc, ctx)
            return GSharpPrinter.Print(unit)
        }

        private func CompileExe(
            workDir string,
            name string,
            source string,
            referenceDlls IReadOnlyList[string]
        ) string {
            let gsPath = Path.Combine(workDir, name + ".gs")
            let dllPath = Path.Combine(workDir, name + ".dll")
            File.WriteAllText(gsPath, source)
            let args = List[string]{
                LiteralConstructionRuntimeParity.FindCompiler(),
                "/target:exe",
                "/targetframework:net10.0",
                "/assemblyname:" + name,
                "/out:" + dllPath
            }
            for r in referenceDlls {
                args.Add("/reference:" + r)
            }
            args.Add(gsPath)
            LiteralConstructionRuntimeParity.RunDotnet(args.ToArray(), source)
            return dllPath
        }
    }
}
