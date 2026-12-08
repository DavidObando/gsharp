// <copyright file="Issue6427GSharpCSharpNightlyTests.gs" company="GSharp">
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

/// Issue #6427: regression coverage for the gsharp-csharp nightly failures:
/// 1. IlVerifyRunner shadow composition when an assembly combines an
///    unmanaged-constraint BadTypeSpec reference, a filter-in-finally
///    StackUnderflow, and a type-scoped AllowUnsafeIl pointer fixture
///    (test/Core.Tests).
/// 2. CSharpTypeMapper isolation when ObliviousContainerFlow inspects
///    anonymous-object creations in a sibling compilation so imported
///    namespace homonym qualification stays intact (test/LanguageServer.Tests).
/// 3. TryBridgeImmutableArrayToNullableElement skipping redundant CastUp
///    when an omitted-type-clause local already infers ImmutableArray[T?]
///    from Enumerable.Select or ImmutableArrayExtensions.Select
///    (tools/cs2gs/Cs2Gs.Translator).
/// 4. ComputeFrozenContainers + method-group ResultSinkRejectsPromotion
///    keeping oblivious .Select(this.MethodGroup).ToList() containers
///    non-null when flowing into fixed non-null external IReadOnlyList[T]
///    sinks (tools/cs2gs/Cs2Gs.Translator).
@Collection("IlVerifyPipeline")
open class Issue6427GSharpCSharpNightlyTests {
    @Fact
    func IlVerifyRunner_ChainsFilterInFinallyShadow_WhenUnsafeFixtureErrorAlsoRemains() {
        if !IlVerifyRunner.IsEnabled || !IlVerifyRunner().EnsureToolAvailable() {
            return
        }
        let workDir = Path.Combine(
            AppContext.BaseDirectory,
            "pipeline-tests",
            "issue6427-ilverify",
            Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(workDir)
        try {
            let depSource = `namespace Dep6427
{
    public static class UnmanagedApi
    {
        public static int SizeOf<T>(T value) where T : unmanaged => 1;
    }
}
`
            let appSource = `using System;
using System.IO;
using Dep6427;

namespace App6427
{
    public unsafe struct UnsafePointerFixture
    {
        public int* Pointer { get; set; }
    }

    public static class Runner
    {
        public static int TouchUnmanaged() => UnmanagedApi.SizeOf(42);

        public static void Cleanup(string path, Func<string, string> hook)
        {
            try
            {
                if (hook != null) hook(path);
            }
            finally
            {
                try
                {
                    if (Directory.Exists(path)) Directory.Delete(path, recursive: true);
                }
                catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
                {
                }
            }
        }
    }
}
`
            let depDll = Path.Combine(workDir, "Dep6427.dll")
            let appDll = Path.Combine(workDir, "App6427.dll")
            EmitCSharpAssembly(depSource, "Dep6427", depDll, Array.Empty[MetadataReference](), allowUnsafe: false)
            EmitCSharpAssembly(
                appSource,
                "App6427",
                appDll,
                []MetadataReference{MetadataReference.CreateFromFile(depDll)},
                allowUnsafe: true
            )

            let result = IlVerifyRunner().Verify(appDll, []string{depDll})
            // The unmanaged-constraint BadTypeSpec and filter-in-finally
            // StackUnderflow must both be shadow-verified away, leaving only
            // the allow-listed UnsafePointerFixture UnmanagedPointer error.
            Assert.NotEmpty(result.Errors)
            Assert.DoesNotContain(
                result.Errors,
                (e IlVerifyError) -> string.Equals(e.Code, "StackUnderflow", StringComparison.Ordinal)
            )
            Assert.DoesNotContain(
                result.Errors,
                (e IlVerifyError) -> string.Equals(e.Code, "BadTypeSpec", StringComparison.Ordinal)
            )
            Assert.Contains(
                result.Errors,
                (e IlVerifyError) -> string.Equals(e.Code, "UnmanagedPointer", StringComparison.Ordinal) &&
                    (e.Method ?? string.Empty).Contains("UnsafePointerFixture", StringComparison.Ordinal)
            )
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func AnonymousTypeInSiblingCompilation_DoesNotCorruptImportedHomonymQualification() {
        let coreSource = `using System.Linq;

namespace CoreNs6427
{
    public sealed class Diagnostic
    {
        public string Id { get; }
        public Diagnostic(string id) { Id = id; }
    }

    public static class AnonHelper
    {
        public static int CountPairs(int[] xs)
        {
            var pairs = xs.Select(x => new { Left = x, Right = x + 1 }).ToList();
            return pairs.Count;
        }
    }
}
`
        let protoSource = `using System.Collections.Generic;

namespace ProtoNs6427
{
    public sealed class Diagnostic
    {
        public string Code { get; }
        public Diagnostic(string code) { Code = code; }
    }

    public sealed class ProbeResult
    {
        public IReadOnlyList<Diagnostic> Diagnostics { get; }
        public ProbeResult(IReadOnlyList<Diagnostic> diagnostics) { Diagnostics = diagnostics; }
        public static ProbeResult Create() => new ProbeResult(new[] { new Diagnostic("TESTLSA01") });
    }
}
`
        let consumerSource = `using System;
using System.Linq;
using CoreNs6427;

namespace Consumer6427
{
    public static class Runner
    {
        public static string Run()
        {
            var bound = ProtoNs6427.ProbeResult.Create();
            var hit = bound.Diagnostics.Any(d => d.Code == "TESTLSA01");
            var coreDiag = new CoreNs6427.Diagnostic("GS0001");
            return hit + "|" + coreDiag.Id + "|" + AnonHelper.CountPairs(new[] { 1, 2 });
        }
    }
}
`
        let coreProject = LoadProject(coreSource, "Core6427", NullableContextOptions.Disable, nil)
        let coreRef = EmitPeReference(coreProject)
        let protoProject = LoadProject(protoSource, "Proto6427", NullableContextOptions.Disable, nil)
        let protoRef = EmitPeReference(protoProject)
        let consumerProject = LoadProject(
            consumerSource,
            "Consumer6427",
            NullableContextOptions.Disable,
            []MetadataReference{coreRef, protoRef}
        )

        let siblings = []CSharpCompilation{
            coreProject.Compilation,
            protoProject.Compilation,
            consumerProject.Compilation
        }
        let corePrinted = TranslateSingle(coreProject, siblings)
        let protoPrinted = TranslateSingle(protoProject, siblings)
        let consumerPrinted = TranslateSingle(consumerProject, siblings)

        Assert.Contains("(d ProtoNs6427.Diagnostic)", consumerPrinted, StringComparison.Ordinal)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-homonym", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let coreDll = CompileLibrary(workDir, "Core6427", corePrinted, Array.Empty[string]())
            let protoDll = CompileLibrary(workDir, "Proto6427", protoPrinted, Array.Empty[string]())
            let fullConsumer = consumerPrinted +
                Environment.NewLine +
                "Console.WriteLine(Runner.Run())" +
                Environment.NewLine
            let appDll = CompileExe(workDir, "Consumer6427", fullConsumer, []string{coreDll, protoDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{coreDll, protoDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullConsumer))
                .Trim()
            Assert.Equal("True|GS0001|2", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func SelectToImmutableArrayWithNullArm_DoesNotEmitRedundantCastUp() {
        let sinkSource = `#nullable enable
using System.Collections.Immutable;
using System.Linq;

namespace Sink6427
{
    public static class TupleApi
    {
        public static string JoinNames(ImmutableArray<string?> names)
            => string.Join(",", names.Select(n => n ?? "<nil>"));
    }
}
`
        let appSource = `using System;
using System.Collections.Generic;
using System.Collections.Immutable;
using System.Linq;
using Sink6427;

namespace App6427Imm
{
    public sealed class FieldItem
    {
        public bool IsImplicit { get; }
        public string Name { get; }
        public FieldItem(bool isImplicit, string name) { IsImplicit = isImplicit; Name = name; }
    }

    public static class Runner
    {
        public static string Run()
        {
            ImmutableArray<FieldItem> immItems = ImmutableArray.Create(
                new FieldItem(false, "Alpha"),
                new FieldItem(true, "Ignored"),
                new FieldItem(false, "Beta"));
            ImmutableArray<string> fromImm = immItems
                .Select(e => e.IsImplicit ? null : e.Name)
                .ToImmutableArray();

            IEnumerable<FieldItem> seqItems = immItems;
            ImmutableArray<string> fromSeq = seqItems
                .Select(e => e.IsImplicit ? null : e.Name)
                .ToImmutableArray();

            return TupleApi.JoinNames(fromImm) + "|" + TupleApi.JoinNames(fromSeq);
        }
    }
}
`
        let sinkProject = LoadProject(sinkSource, "Sink6427", NullableContextOptions.Enable, nil)
        let sinkRef = EmitPeReference(sinkProject)
        let appProject = LoadProject(
            appSource,
            "App6427Imm",
            NullableContextOptions.Disable,
            []MetadataReference{sinkRef}
        )

        let siblings = []CSharpCompilation{sinkProject.Compilation, appProject.Compilation}
        let sinkPrinted = TranslateSingle(sinkProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        Assert.DoesNotContain(".CastUp[", appPrinted, StringComparison.Ordinal)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-imm", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let sinkDll = CompileLibrary(workDir, "Sink6427", sinkPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "App6427Imm", fullApp, []string{sinkDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{sinkDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("Alpha,<nil>,Beta|Alpha,<nil>,Beta", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func MethodGroupSelectToList_FlowingToFixedExternalContainerSinks_CompilesVerifiesAndRuns() {
        let modelSource = `using System.Collections.Generic;
using System.Linq;

namespace Model6427
{
    public sealed class Node
    {
        public string Text { get; }
        public Node(string text) { Text = text; }
    }

    public sealed class TypeNode
    {
        public IReadOnlyList<Node> BaseArgs { get; }
        public TypeNode(IReadOnlyList<Node> baseArgs) { BaseArgs = baseArgs; }
    }

    public sealed class IndexNode
    {
        public IReadOnlyList<Node> Indices { get; }
        public IndexNode(IReadOnlyList<Node> indices) { Indices = indices; }
    }

    public sealed class AllocNode
    {
        public IReadOnlyList<Node> Dimensions { get; }
        public AllocNode(IReadOnlyList<Node> dimensions) { Dimensions = dimensions; }
    }

    public sealed class StackNode
    {
        public IReadOnlyList<Node> Elements { get; }
        public StackNode(IReadOnlyList<Node> elements) { Elements = elements; }
    }
}
`
        let translatorSource = `using System;
using System.Collections.Generic;
using System.Linq;
using Model6427;

namespace Translator6427
{
    public sealed class Builder
    {
        private Node MapNode(string raw)
        {
            if (raw == "none") return null;
            return new Node(raw);
        }

        private List<Node> MapBaseArgs(string[] inputs)
        {
            if (inputs == null) return null;
            return inputs.Select(this.MapNode).ToList();
        }

        private List<Node> MapIndices(string[] inputs)
        {
            return inputs.Select(this.MapNode).ToList();
        }

        public string BuildAll(string[] inputs)
        {
            List<Node> baseArgs = this.MapBaseArgs(inputs);
            var typeNode = new TypeNode(baseArgs);

            var indexNode = new IndexNode(this.MapIndices(inputs));

            IReadOnlyList<Node> dimensions;
            if (inputs.Length == 0)
            {
                dimensions = new List<Node>();
            }
            else
            {
                dimensions = inputs.Select(this.MapNode).ToList();
            }
            var allocNode = new AllocNode(dimensions);

            List<Node> elements = null;
            if (inputs.Length > 0)
            {
                elements = inputs.Select(this.MapNode).ToList();
            }
            var stackNode = new StackNode(elements);

            return string.Join(",", typeNode.BaseArgs.Select(n => n.Text)) + "|" +
                string.Join(",", indexNode.Indices.Select(n => n.Text)) + "|" +
                string.Join(",", allocNode.Dimensions.Select(n => n.Text)) + "|" +
                string.Join(",", stackNode.Elements.Select(n => n.Text));
        }
    }
}
`
        let modelProject = LoadProject(modelSource, "Model6427", NullableContextOptions.Disable, nil)
        let modelRef = EmitPeReference(modelProject)
        let translatorProject = LoadProject(
            translatorSource,
            "Translator6427",
            NullableContextOptions.Disable,
            []MetadataReference{modelRef}
        )

        let siblings = []CSharpCompilation{modelProject.Compilation, translatorProject.Compilation}
        let modelPrinted = TranslateSingle(modelProject, siblings)
        let translatorPrinted = TranslateSingle(translatorProject, siblings)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-containers", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let modelDll = CompileLibrary(workDir, "Model6427", modelPrinted, Array.Empty[string]())
            let fullApp = translatorPrinted +
                Environment.NewLine +
                "Console.WriteLine(Builder().BuildAll([]string{\"a\", \"b\"}))" +
                Environment.NewLine
            let appDll = CompileExe(workDir, "Translator6427", fullApp, []string{modelDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{modelDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("a,b|a,b|a,b|a,b", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func CompilerAndTranslatorRegressionShapes_CompileVerifyAndRun() {
        let modelSource = `using System.Collections.Generic;
using System.Linq;

namespace Sink6427Extra
{
    public static class Consumer
    {
        public static string JoinArgs(IReadOnlyList<string> args) => string.Join(",", args);
        public static string JoinSeq(IEnumerable<string> args) => string.Join(",", args);
    }
}
`
        let appSource = `using System;
using System.Collections.Generic;
using System.Linq;
using Sink6427Extra;

namespace App6427Extra
{
    public sealed class Box
    {
        public string Value { get; }
        public Box(string value) { Value = value ?? "<nil>"; }
    }

    public static class Runner
    {
        private static string MaybeNull(bool flag) => flag ? "ok" : null;

        private static string[] GetNames() => new[] { "alpha", "beta" };

        private static string TakeParams(params string[] items) => string.Join(":", items);
        private static string ForwardArray(string[] arguments) => Consumer.JoinArgs(arguments);
        private static string ForwardParams(params string[] args) => Consumer.JoinArgs(args);
        private static string TakeArray(string[] args) => string.Join(":", args);
        private static string FilterWithOptFlag(string optFlag)
        {
            var filtered2 = new[] { "x", optFlag, null, "y" }.Where(x => x is not null).ToArray();
            return TakeArray(filtered2);
        }

        private static IEnumerable<object[]> YieldRows(bool empty)
        {
            if (empty)
            {
                yield return new object[] { null };
                yield break;
            }
            yield return new object[] { "row" };
        }

        public static string Run()
        {
            // 1. Array.ConvertAll[Type, string?] with explicitly typed lambda parameter
            var typeNames = string.Join(
                ",",
                Array.ConvertAll(new[] { typeof(Box) }, t => t.FullName));

            // 2. Activator.CreateInstance(Type, object[])
            object[] ctorArgs = new object[] { "created" };
            var box = (Box)Activator.CreateInstance(typeof(Box), ctorArgs);

            // 3. params string[] receiving both []string array and nullable expanded arg
            string[] arrRefs = new[] { "r1", "r2" };
            var p1 = TakeParams(arrRefs);
            var p2 = TakeParams(MaybeNull(true));

            // 4. .Where(x => x is not null).ToArray() on widened array into var local -> non-null sink
            var filtered = new[] { "a", null, "b" }
                .Where(x => x is not null)
                .ToArray();
            var fOut = Consumer.JoinArgs(filtered) + "/" + Consumer.JoinSeq(filtered);

            // 5. Conditional expression with non-literal []string and literal arm -> string.Join
            var attrs = false ? GetNames() : new[] { "<none>" };
            var aOut = string.Join(",", attrs);

            // 6. Iterator yielding []object? { null }
            var yOut = YieldRows(true).First()[0] == null ? "nil" : "val";

            // 7. var/string[] + array param + params flowing into external IReadOnlyList<string> AND anonymous DTO (Issues #4790/#4792/#4801)
            string compiler = MaybeNull(true);
            string[] cliArgs = new[] { compiler, "--flag" }.Concat(new[] { "end" }).ToArray();
            var cOut = Consumer.JoinArgs(cliArgs);
            var anonDto = new { Argv = cliArgs };
            var arrFwd = ForwardArray(new[] { compiler, "arr" });
            var paramsFwd = ForwardParams(compiler, "prm");

            // 8. Implicit array widened by nullable parameter -> .Where(x => x is not null).ToArray() -> string[] (Issue #2920)
            var f2Out = FilterWithOptFlag(null);

            return (typeNames.Contains("Box") ? "T" : "F") + "|" +
                box.Value + "|" + p1 + "|" + p2 + "|" + fOut + "|" + aOut + "|" + yOut + "|" + cOut + ":" + anonDto.Argv.Length + "|" + arrFwd + "|" + paramsFwd + "|" + f2Out;
        }
    }
}
`
        let modelProject = LoadProject(modelSource, "Sink6427Extra", NullableContextOptions.Disable, nil)
        let modelRef = EmitPeReference(modelProject)
        let appProject = LoadProject(
            appSource,
            "App6427Extra",
            NullableContextOptions.Disable,
            []MetadataReference{modelRef}
        )

        let siblings = []CSharpCompilation{modelProject.Compilation, appProject.Compilation}
        let modelPrinted = TranslateSingle(modelProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-extra", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let modelDll = CompileLibrary(workDir, "Sink6427Extra", modelPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "App6427Extra", fullApp, []string{modelDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{modelDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("T|created|r1:r2|ok|a,b/a,b|<none>|nil|ok,--flag,end:3|ok,arr|ok,prm|x:y", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func ParamsMixedNormalFormAndNullableCallers_PreserveNullAtRuntime() {
        const source = `using System;

namespace Params6427
{
    public static class Runner
    {
        private static string MaybeNull(bool flag) => flag ? "ok" : null;
        private static int Count(params string[] xs) => xs.Length;

        public static string Run()
        {
            string[] nonNullArr = new[] { "a", "b" };
            int c1 = Count(nonNullArr);
            int c2 = Count(xs: nonNullArr);
            int c3 = Count(MaybeNull(false));
            var nullableArr = new string[] { null };
            int c4 = Count(nullableArr);
            return c1 + "|" + c2 + "|" + c3 + "|" + c4;
        }
    }
}
`
        let project = LoadProject(source, "Params6427", NullableContextOptions.Disable, nil)
        let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-params", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "Params6427", fullApp, Array.Empty[string]())
            let verified = IlVerifyRunner().Verify(appDll, Array.Empty[string]())
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("2|2|1|1", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func LinkedParamsHelper_NamedNormalFormAndNullableCaller_TranslateIdenticallyAndRun() {
        const sharedSource = `namespace LinkedParams6427
{
    public static class SharedHelper
    {
        public static int P(params string[] items) => items.Length;
    }
}
`
        const callerASource = `namespace LinkedParams6427
{
    public static class CallerA
    {
        public static int Run()
        {
            string[] values = new[] { "a", "b", "c" };
            return SharedHelper.P(items: values);
        }
    }
}
`
        const callerBSource = `namespace LinkedParams6427
{
    public static class CallerB
    {
        public static int Run() => SharedHelper.P(null, "x");
    }
}
`
        let sharedPath = "/virtual/LinkedParams6427/SharedHelper.cs"
        let parseOptions = CSharpParseOptions.Default
        let sharedTreeA = CSharpSyntaxTree.ParseText(sharedSource, parseOptions, sharedPath)
        let sharedTreeB = CSharpSyntaxTree.ParseText(sharedSource, parseOptions, sharedPath)
        let callerATree = CSharpSyntaxTree.ParseText(
            callerASource,
            parseOptions,
            "/virtual/LinkedParams6427/CallerA.cs"
        )
        let callerBTree = CSharpSyntaxTree.ParseText(
            callerBSource,
            parseOptions,
            "/virtual/LinkedParams6427/CallerB.cs"
        )
        let refs = CSharpProjectLoader.RuntimeReferences()
        let compA = CSharpCompilation.Create(
            "LinkedParamsA",
            []SyntaxTree{sharedTreeA, callerATree},
            refs,
            CSharpCompilationOptions(
                OutputKind.DynamicallyLinkedLibrary,
                nullableContextOptions: NullableContextOptions.Disable
            )
        )
        let compB = CSharpCompilation.Create(
            "LinkedParamsB",
            []SyntaxTree{sharedTreeB, callerBTree},
            refs,
            CSharpCompilationOptions(
                OutputKind.DynamicallyLinkedLibrary,
                nullableContextOptions: NullableContextOptions.Disable
            )
        )
        let repo = []CSharpCompilation{compA, compB}
        let sharedModelA = compA.GetSemanticModel(sharedTreeA)
        let sharedModelB = compB.GetSemanticModel(sharedTreeB)
        let callerAModel = compA.GetSemanticModel(callerATree)
        let callerBModel = compB.GetSemanticModel(callerBTree)

        let ctxSharedA = TranslationContext(compA, sharedModelA, sharedPath, repo, repo)
        let ctxSharedB = TranslationContext(compB, sharedModelB, sharedPath, repo, repo)
        let ctxCallerA = TranslationContext(compA, callerAModel, callerATree.FilePath, repo, repo)
        let ctxCallerB = TranslationContext(compB, callerBModel, callerBTree.FilePath, repo, repo)

        let printedSharedA = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                LoadedDocument(sharedPath, sharedTreeA, sharedModelA),
                ctxSharedA
            )
        )
        let printedSharedB = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                LoadedDocument(sharedPath, sharedTreeB, sharedModelB),
                ctxSharedB
            )
        )
        Assert.Equal(printedSharedA, printedSharedB)

        let printedCallerA = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                LoadedDocument(callerATree.FilePath, callerATree, callerAModel),
                ctxCallerA
            )
        )
        let printedCallerB = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                LoadedDocument(callerBTree.FilePath, callerBTree, callerBModel),
                ctxCallerB
            )
        )

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-linked-params", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let sharedFile = Path.Combine(workDir, "SharedHelper.gs")
            let callerAFile = Path.Combine(workDir, "CallerA.gs")
            let callerBFile = Path.Combine(workDir, "CallerB.gs")
            let mainFile = Path.Combine(workDir, "Main.gs")
            File.WriteAllText(sharedFile, printedSharedA)
            File.WriteAllText(callerAFile, printedCallerA)
            File.WriteAllText(callerBFile, printedCallerB)
            File.WriteAllText(mainFile, `package LinkedParams6427
import System
Console.WriteLine("${CallerA.Run()}|${CallerB.Run()}")
`)
            let outputPath = Path.Combine(workDir, "LinkedParamsApp.dll")
            let args = List[string]{
                "exec",
                GscInvoker.Resolve(nil, "Release", AppContext.BaseDirectory)!!,
                "/target:exe",
                "/targetframework:net10.0",
                "/out:" + outputPath,
                sharedFile,
                callerAFile,
                callerBFile,
                mainFile
            }
            LiteralConstructionRuntimeParity.RunDotnet(
                args.ToArray(),
                printedSharedA + "\n" + printedCallerA + "\n" + printedCallerB
            )
            let verified = IlVerifyRunner().Verify(outputPath, Array.Empty[string]())
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{outputPath}, printedSharedA))
                .Trim()
            Assert.Equal("3|2", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func ImmutableArraySelectDefaultValueType_StillBridgesWithCastUp() {
        const source = `#nullable enable
using System;
using System.Collections.Immutable;
using System.Linq;

namespace ImmutableDefault6427
{
    public static class Runner
    {
        private static string Consume(ImmutableArray<object?> items) => items.Length + ":" + items[0];

        public static string Run()
        {
            ImmutableArray<object> values = Enumerable.Select<int, object>(new[] { 1 }, _ => default(int)).ToImmutableArray();
            return Consume(values);
        }
    }
}
`
        let project = LoadProject(source, "ImmutableDefault6427", NullableContextOptions.Enable, nil)
        let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})
        Assert.Contains("CastUp", printed, StringComparison.Ordinal)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-imm-default", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "ImmutableDefault6427", fullApp, Array.Empty[string]())
            let verified = IlVerifyRunner().Verify(appDll, Array.Empty[string]())
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("1:0", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func ImmutableArraySelectUserDefinedConversionFromDefault_StillBridgesWithCastUp() {
        const source = `#nullable enable
using System;
using System.Collections.Immutable;
using System.Linq;

namespace ImmutableUserConv6427
{
    public sealed class Box
    {
        public string Label { get; }
        public Box(string? s) { Label = s ?? "from-nil"; }
        public static implicit operator Box(string? s) => new Box(s);
    }

    public static class Runner
    {
        private static string Consume(ImmutableArray<Box?> items) => items.Length + ":" + items[0]?.Label;

        public static string Run()
        {
            ImmutableArray<Box> values = Enumerable.Select<int, Box>(new[] { 1 }, _ => default(string)).ToImmutableArray();
            return Consume(values);
        }
    }
}
`
        let project = LoadProject(source, "ImmutableUserConv6427", NullableContextOptions.Enable, nil)
        let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})
        Assert.Contains("CastUp", printed, StringComparison.Ordinal)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-imm-uconv", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "ImmutableUserConv6427", fullApp, Array.Empty[string]())
            let verified = IlVerifyRunner().Verify(appDll, Array.Empty[string]())
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("1:from-nil", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func ConditionalArrayLiteralWithNullableCallAndNonNullSibling_PreservesNullWithoutThrowing() {
        const source = `using System;

namespace CondNullableArm6427
{
    public static class Runner
    {
        private static string Missing() => null;

        private static string Pick(bool flag)
        {
            var xs = flag ? Environment.GetCommandLineArgs() : new[] { Missing() };
            return xs[0] == null ? "nil" : "non-nil";
        }

        public static string Run() => Pick(false) + "|" + Pick(true);
    }
}
`
        let project = LoadProject(source, "CondNullableArm6427", NullableContextOptions.Disable, nil)
        let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-cond-missing", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CondNullableArm6427", fullApp, Array.Empty[string]())
            let verified = IlVerifyRunner().Verify(appDll, Array.Empty[string]())
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("nil|non-nil", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func ParamsEarlyReturnOnNullBeforeExternalEnumerable_PreservesNullAtRuntime() {
        const externalSource = `#nullable enable
using System.Collections.Generic;
using System.Linq;

namespace ExtEnum6427
{
    public static class External
    {
        public static int Count(IEnumerable<string> items) => items.Count();
    }
}
`
        const appSource = `using System;
using ExtEnum6427;

namespace ParamsExtEnum6427
{
    public static class Runner
    {
        private static string MaybeNull(bool flag) => flag ? "ok" : null;

        private static int Count(params string[] xs)
        {
            if (xs[0] == null)
            {
                return xs.Length;
            }
            return External.Count(xs);
        }

        public static string Run() => Count(MaybeNull(false), "x") + "|" + Count("a", "b", "c");
    }
}
`
        let extProject = LoadProject(externalSource, "ExtEnum6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "ParamsExtEnum6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-params-ext", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtEnum6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "ParamsExtEnum6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("2|3", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func TwoFileConditionalArrayLiteralWithNullableCall_DoesNotThrowCrossTreeSemanticModelError() {
        const helperSource = `using System;

namespace TwoFileCond6427
{
    public static class Helper
    {
        private static string Missing() => null;

        public static string[] Pick(bool flag)
        {
            var xs = flag ? Environment.GetCommandLineArgs() : new[] { Missing() };
            return xs;
        }
    }
}
`
        const callerSource = `using System;

namespace TwoFileCond6427
{
    public static class Caller
    {
        public static string Run()
        {
            var a = Helper.Pick(false);
            var b = Helper.Pick(true);
            return (a[0] == null ? "nil" : "non-nil") + "|" + (b[0] == null ? "nil" : "non-nil");
        }
    }
}
`
        let parseOptions = CSharpParseOptions.Default
        let helperTree = CSharpSyntaxTree.ParseText(helperSource, parseOptions, "/virtual/TwoFileCond6427/Helper.cs")
        let callerTree = CSharpSyntaxTree.ParseText(callerSource, parseOptions, "/virtual/TwoFileCond6427/Caller.cs")
        let refs = CSharpProjectLoader.RuntimeReferences()
        let comp = CSharpCompilation.Create(
            "TwoFileCond6427",
            []SyntaxTree{helperTree, callerTree},
            refs,
            CSharpCompilationOptions(
                OutputKind.DynamicallyLinkedLibrary,
                nullableContextOptions: NullableContextOptions.Disable
            )
        )
        let helperModel = comp.GetSemanticModel(helperTree)
        let callerModel = comp.GetSemanticModel(callerTree)
        let repo = []CSharpCompilation{comp}

        // Translating Caller first forces the compilation-wide oblivious flow scan to inspect
        // Helper's conditional array literal while `this.context` is bound to Caller's tree.
        let printedCaller = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                LoadedDocument(callerTree.FilePath, callerTree, callerModel),
                TranslationContext(comp, callerModel, callerTree.FilePath, repo, repo)
            )
        )
        let printedHelper = GSharpPrinter.Print(
            CSharpToGSharpTranslator().TranslateDocument(
                LoadedDocument(helperTree.FilePath, helperTree, helperModel),
                TranslationContext(comp, helperModel, helperTree.FilePath, repo, repo)
            )
        )

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-two-file-cond", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let helperFile = Path.Combine(workDir, "Helper.gs")
            let callerFile = Path.Combine(workDir, "Caller.gs")
            let mainFile = Path.Combine(workDir, "Main.gs")
            File.WriteAllText(helperFile, printedHelper)
            File.WriteAllText(callerFile, printedCaller)
            File.WriteAllText(mainFile, `package TwoFileCond6427
import System
Console.WriteLine(Caller.Run())
`)
            let outputPath = Path.Combine(workDir, "TwoFileCond6427.dll")
            let args = List[string]{
                "exec",
                GscInvoker.Resolve(nil, "Release", AppContext.BaseDirectory)!!,
                "/target:exe",
                "/targetframework:net10.0",
                "/out:" + outputPath,
                helperFile,
                callerFile,
                mainFile
            }
            LiteralConstructionRuntimeParity.RunDotnet(args.ToArray(), printedHelper + "\n" + printedCaller)
            let verified = IlVerifyRunner().Verify(outputPath, Array.Empty[string]())
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{outputPath}, printedHelper))
                .Trim()
            Assert.Equal("nil|non-nil", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func ImmutableArraySelectDefaultString_StillBridgesWithCastUp() {
        const source = `#nullable enable
using System;
using System.Collections.Immutable;
using System.Linq;

namespace ImmutableDefaultStr6427
{
    public static class Runner
    {
        private static string Consume(ImmutableArray<string?> items) =>
            items.Length == 0 ? "0" : items.Length + ":" + (items[0] ?? "nil");

        public static string Run()
        {
            ImmutableArray<string> emptyValues = Enumerable.Select<int, string>(Array.Empty<int>(), _ => default(string)).ToImmutableArray();
            bool keep = true;
            ImmutableArray<string> values = Enumerable.Select<int, string>(new[] { 1 }, _ => keep ? "ok" : default(string)).ToImmutableArray();
            return Consume(emptyValues) + "|" + Consume(values);
        }
    }
}
`
        let project = LoadProject(source, "ImmutableDefaultStr6427", NullableContextOptions.Enable, nil)
        let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})
        Assert.Contains("CastUp", printed, StringComparison.Ordinal)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-imm-default-str", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "ImmutableDefaultStr6427", fullApp, Array.Empty[string]())
            let verified = IlVerifyRunner().Verify(appDll, Array.Empty[string]())
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("0|1:ok", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func ParamsEarlyReturnOnNullBeforeExternalReadOnlyList_PreservesNullAtRuntime() {
        const externalSource = `#nullable enable
using System.Collections.Generic;

namespace ExtReadOnly6427
{
    public static class External
    {
        public static int CountReadOnlyList(IReadOnlyList<string> items) => items.Count;
        public static int CountReadOnlyCollection(IReadOnlyCollection<string> items) => items.Count;
        public static bool SameListIdentity(IReadOnlyList<string> items, object original) => ReferenceEquals(items, original);
        public static bool SameCollectionIdentity(IReadOnlyCollection<string> items, object original) => ReferenceEquals(items, original);
        public static bool SameEnumerableIdentity(IEnumerable<string> items, object original) => ReferenceEquals(items, original);
    }
}
`
        const appSource = `using System;
using ExtReadOnly6427;

namespace ParamsExtReadOnly6427
{
    public static class Runner
    {
        private static string MaybeNull(bool flag) => flag ? "ok" : null;
        private static string Missing() => null;

        private static int CountList(params string[] xs)
        {
            if (xs[0] == null)
            {
                return xs.Length;
            }
            return External.CountReadOnlyList(xs);
        }

        private static int CountCollection(params string[] xs)
        {
            if (xs[0] == null)
            {
                return xs.Length;
            }
            return External.CountReadOnlyCollection(xs);
        }

        private static int CountOrdinaryArray(string[] xs, bool writeNull)
        {
            if (writeNull)
            {
                xs[0] = Missing();
            }
            if (xs[0] == null)
            {
                return xs.Length;
            }
            return External.CountReadOnlyList(xs);
        }

        private static string CheckIdentity(params string[] xs)
        {
            return External.SameListIdentity(xs, xs) + ":" +
                External.SameCollectionIdentity(xs, xs) + ":" +
                External.SameEnumerableIdentity(xs, xs);
        }

        private static string CheckOrdinaryIdentity(string[] xs, bool writeNull)
        {
            if (writeNull)
            {
                xs[0] = Missing();
            }
            return External.SameListIdentity(xs, xs) + ":" +
                External.SameEnumerableIdentity(xs, xs);
        }

        public static string Run()
        {
            var original = new[] { "a", "b" };
            var ordinaryA = new[] { "x", "y" };
            var ordinaryB = new[] { "x", "y", "z" };
            var ordinaryC = new[] { "p", "q" };
            return CountList(MaybeNull(false), "x") + "|" +
                CountList("a", MaybeNull(false)) + "|" +
                CountList("a", "b", "c") + "|" +
                CountCollection(MaybeNull(false), "x") + "|" +
                CountCollection("a", MaybeNull(false)) + "|" +
                CountCollection("a", "b", "c") + "|" +
                CountOrdinaryArray(ordinaryA, true) + "|" +
                CountOrdinaryArray(ordinaryB, false) + "|" +
                CheckIdentity(original) + "|" +
                CheckIdentity(MaybeNull(false), "x") + "|" +
                CheckIdentity(null, "x") + "|" +
                CheckOrdinaryIdentity(ordinaryC, true);
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExtReadOnly6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "ParamsExtReadOnly6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-params-ext-ro", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtReadOnly6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "ParamsExtReadOnly6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("2|2|3|2|2|3|2|3|True:True:True|True:True:True|True:True:True|True:True", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func WidenedOrdinaryArrayParameter_CalledWithMetadataArray_BridgesZeroCopyAndPreservesMutation() {
        const source = `using System;

namespace OrdinaryMetaArray6427
{
    public static class Runner
    {
        private static string Missing() => null;

        private static int F(string[] xs)
        {
            xs[0] = Missing();
            return xs[0] == null ? xs.Length : -1;
        }

        private static bool MutateAndCheckIdentity(string[] xs, object original)
        {
            xs[0] = Missing();
            return xs[0] == null && ReferenceEquals(xs, original);
        }

        public static string Run()
        {
            var directCount = F(Environment.GetCommandLineArgs());
            var unmutated = Environment.GetCommandLineArgs();
            var localCount = F(unmutated);
            var arr = Environment.GetCommandLineArgs();
            arr = Environment.GetCommandLineArgs();
            var sameIdentity = MutateAndCheckIdentity(arr, arr);
            var mutatedVisible = arr[0] == null;
            return (directCount >= 1) + "|" + (localCount >= 1) + "|" + sameIdentity + "|" + mutatedVisible;
        }
    }
}
`
        let project = LoadProject(source, "OrdinaryMetaArray6427", NullableContextOptions.Disable, nil)
        let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-ord-meta-array", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "OrdinaryMetaArray6427", fullApp, Array.Empty[string]())
            let verified = IlVerifyRunner().Verify(appDll, Array.Empty[string]())
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("True|True|True|True", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func FrozenSourceReadOnlyListForwarder_BridgesPromotedParamsArrayZeroCopy() {
        const externalSource = `#nullable enable
using System.Collections.Generic;

namespace ExtFrozenFwd6427
{
    public static class External
    {
        public static int CountReadOnlyList(IReadOnlyList<string> items) => items.Count;
        public static bool SameListIdentity(IReadOnlyList<string> items, object original) => ReferenceEquals(items, original);
    }
}
`
        const appSource = `using System;
using System.Collections.Generic;
using ExtFrozenFwd6427;

namespace FrozenSourceFwd6427
{
    public static class Runner
    {
        private static string MaybeNull(bool flag) => flag ? "ok" : null;

        private static int Forward(IReadOnlyList<string> items) => External.CountReadOnlyList(items);

        private static bool ForwardIdentity(IReadOnlyList<string> items, object original) =>
            External.SameListIdentity(items, original);

        private static int CountViaForward(params string[] xs)
        {
            if (xs[0] == null)
            {
                return xs.Length;
            }
            return Forward(xs);
        }

        private static bool CheckIdentity(params string[] xs) => ForwardIdentity(xs, xs);

        public static string Run() =>
            CountViaForward(MaybeNull(false), "x") + "|" +
            CountViaForward("a", MaybeNull(false)) + "|" +
            CountViaForward("a", "b", "c") + "|" +
            CheckIdentity(MaybeNull(false), "x");
    }
}
`
        let extProject = LoadProject(externalSource, "ExtFrozenFwd6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "FrozenSourceFwd6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-frozen-src-fwd", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtFrozenFwd6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "FrozenSourceFwd6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("2|2|3|True", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func ObliviousExternalReadOnlyListConsumer_PreservesNullOuterArrayWithoutAsserting() {
        const externalSource = `using System.Collections.Generic;

namespace ExtObliviousRo6427
{
    public static class ExternalOblivious
    {
        public static int Count(IReadOnlyList<string> items) => items == null ? -1 : items.Count;
    }
}
`
        const appSource = `using System;
using ExtObliviousRo6427;

namespace ObliviousOuterNull6427
{
    public static class Runner
    {
        private static string Missing() => null;

        private static int Call(bool setNull)
        {
            string[] xs = new string[] { null, "ok" };
            if (setNull)
            {
                xs = null;
            }
            return ExternalOblivious.Count(xs);
        }

        public static string Run() => Call(true) + "|" + Call(false);
    }
}
`
        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-obliv-ext-null", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = Path.Combine(workDir, "ExtObliviousRo6427.dll")
            EmitCSharpAssembly(externalSource, "ExtObliviousRo6427", extDll, Array.Empty[MetadataReference](), false)
            let extRef = MetadataReference.CreateFromFile(extDll)
            let appProject = LoadProject(
                appSource,
                "ObliviousOuterNull6427",
                NullableContextOptions.Disable,
                []MetadataReference{extRef}
            )
            let appPrinted = TranslateSingle(appProject, []CSharpCompilation{appProject.Compilation})
            Assert.DoesNotContain("(xs!!)", appPrinted, StringComparison.Ordinal)

            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "ObliviousOuterNull6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("-1|2", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func ListSelectMissingAndElementWriteToExternalReadOnlyList_PreservesNullAndIdentity() {
        const externalSource = `#nullable enable
using System.Collections.Generic;

namespace ExtListRo6427
{
    public static class External
    {
        public static int Count(IReadOnlyList<string> items) => items.Count;
        public static bool SameIdentity(IReadOnlyList<string> items, object original) => ReferenceEquals(items, original);
    }
}
`
        const appSource = `using System;
using System.Collections.Generic;
using System.Linq;
using ExtListRo6427;

namespace ListExtRo6427
{
    public static class Runner
    {
        private static string Missing(string s) => s == "none" ? null : s;
        private static string MissingNoArg() => null;

        private static string SelectFlow(string[] inputs)
        {
            List<string> xs = inputs.Select(Missing).ToList();
            return External.Count(xs) + ":" + External.SameIdentity(xs, xs);
        }

        private static int WriteBeforeGuard(List<string> xs, bool writeNull)
        {
            if (writeNull)
            {
                xs[0] = MissingNoArg();
            }
            if (xs[0] == null)
            {
                return xs.Count;
            }
            return External.Count(xs);
        }

        public static string Run()
        {
            var a = new List<string> { "x", "y" };
            var b = new List<string> { "x", "y", "z" };
            return SelectFlow(new[] { "none", "ok" }) + "|" +
                WriteBeforeGuard(a, true) + "|" +
                WriteBeforeGuard(b, false);
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExtListRo6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "ListExtRo6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-list-ext-ro", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtListRo6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "ListExtRo6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("2:True|2|3", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func AnnotatedMetadataAsMethod_StillBridgesToWidenedArrayLocal() {
        const externalSource = `#nullable enable
namespace ExtAsMethod6427
{
    public static class External
    {
        public static string[] As<T>() => new[] { "a", "b" };
    }
}
`
        const appSource = `using System;
using ExtAsMethod6427;

namespace CallerAsMethod6427
{
    public static class Runner
    {
        private static string Missing() => null;

        private static bool MutateAndCheckIdentity(string[] xs, object original)
        {
            xs[0] = Missing();
            return xs[0] == null && ReferenceEquals(xs, original);
        }

        public static string Run()
        {
            var arr = External.As<int>();
            arr = External.As<int>();
            var same = MutateAndCheckIdentity(arr, arr);
            return same + "|" + (arr[0] == null);
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExtAsMethod6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "CallerAsMethod6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-ext-as", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtAsMethod6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CallerAsMethod6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("True|True", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func TaggedUnrelatedIndexer_DoesNotPromoteTypeParameter() {
        const externalSource = `#nullable enable
namespace ExtTagged6427
{
    public sealed class Tagged<T>
    {
        private object? _slot = "init";
        public object? this[int i]
        {
            get => _slot;
            set => _slot = value;
        }
    }

    public static class Api
    {
        public static Tagged<string> Make() => new Tagged<string>();
    }
}
`
        const appSource = `using System;
using ExtTagged6427;

namespace CallerTagged6427
{
    public static class Runner
    {
        private static string F(Tagged<string> x)
        {
            x[0] = null;
            return x[0] == null ? "nil" : "non-nil";
        }

        public static string Run() => F(Api.Make());
    }
}
`
        let extProject = LoadProject(externalSource, "ExtTagged6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "CallerTagged6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)
        Assert.DoesNotContain("Tagged[string?]", appPrinted, StringComparison.Ordinal)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-tagged", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtTagged6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CallerTagged6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("nil", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func ParamsEarlyReturnOnNullBeforeExternalMutableCollectionAndList_PreservesNullAndIdentity() {
        const externalSource = `#nullable enable
using System.Collections.Generic;

namespace ExtMutableColl6427
{
    public static class External
    {
        public static int CountCollection(ICollection<string> items) => items.Count;
        public static int CountList(IList<string> items) => items.Count;
        public static bool SameCollectionIdentity(ICollection<string> items, object original) => ReferenceEquals(items, original);
        public static bool SameListIdentity(IList<string> items, object original) => ReferenceEquals(items, original);
    }
}
`
        const appSource = `using System;
using ExtMutableColl6427;

namespace ParamsExtMutable6427
{
    public static class Runner
    {
        private static string MaybeNull(bool flag) => flag ? "ok" : null;

        private static int ViaCollection(params string[] xs)
        {
            if (xs[0] == null)
            {
                return xs.Length;
            }
            return External.CountCollection(xs);
        }

        private static int ViaList(params string[] xs)
        {
            if (xs[0] == null)
            {
                return xs.Length;
            }
            return External.CountList(xs);
        }

        private static string CheckIdentity(params string[] xs) =>
            External.SameCollectionIdentity(xs, xs) + ":" + External.SameListIdentity(xs, xs);

        public static string Run() =>
            ViaCollection(MaybeNull(false), "x") + "|" +
            ViaCollection("a", MaybeNull(false)) + "|" +
            ViaCollection("a", "b", "c") + "|" +
            ViaList(MaybeNull(false), "x") + "|" +
            ViaList("a", MaybeNull(false)) + "|" +
            ViaList("a", "b", "c") + "|" +
            CheckIdentity(MaybeNull(false), "x");
    }
}
`
        let extProject = LoadProject(externalSource, "ExtMutableColl6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "ParamsExtMutable6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-ext-mutable", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtMutableColl6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "ParamsExtMutable6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("2|2|3|2|2|3|True:True", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func WidenedListParameter_CalledWithMetadataList_BridgesZeroCopyAndPreservesMutation() {
        const externalSource = `#nullable enable
using System.Collections.Generic;

namespace ExtMetaList6427
{
    public static class Api
    {
        public static List<string> Make() => new List<string> { "a", "b" };
    }
}
`
        const appSource = `using System;
using System.Collections.Generic;
using ExtMetaList6427;

namespace CallerMetaList6427
{
    public static class Runner
    {
        private static string Missing() => null;

        private static int F(List<string> xs)
        {
            xs[0] = Missing();
            return xs[0] == null ? xs.Count : -1;
        }

        private static bool MutateAndCheckIdentity(List<string> xs, object original)
        {
            xs[0] = Missing();
            return xs[0] == null && ReferenceEquals(xs, original);
        }

        public static string Run()
        {
            var directCount = F(Api.Make());
            var list = Api.Make();
            list = Api.Make();
            var same = MutateAndCheckIdentity(list, list);
            return directCount + "|" + same + "|" + (list[0] == null);
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExtMetaList6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "CallerMetaList6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-meta-list", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtMetaList6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CallerMetaList6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("2|True|True", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func InlineSelectPipelinesIntoExternalReadOnlyList_PreserveNullWithoutThrowing() {
        const externalSource = `#nullable enable
using System.Collections.Generic;
using System.Linq;

namespace ExtInlineSeq6427
{
    public static class External
    {
        public static int Count(IReadOnlyList<string> items) => items.Count;
        public static int CountEnum(IEnumerable<string> items) => items.Count();
    }
}
`
        const appSource = `using System;
using System.Linq;
using ExtInlineSeq6427;

namespace InlineSeqCaller6427
{
    public static class Runner
    {
        private static string Missing(string s) => null;

        public static string Run()
        {
            var inputs = new[] { "x" };
            return External.Count(inputs.Select(Missing).ToList()) + "|" +
                External.Count(inputs.Select(Missing).ToArray()) + "|" +
                External.CountEnum(inputs.Select(Missing));
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExtInlineSeq6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "InlineSeqCaller6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-inline-seq", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtInlineSeq6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "InlineSeqCaller6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("1|1|1", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func UserDefinedBoxConversionIntoWidenedBoxParameterAndLocal_ExecutesOperator() {
        const externalSource = `#nullable enable
using System;

namespace ExtUserConvBox6427
{
    public sealed class Box<T>
    {
        private T _value;
        public Box(T value) => _value = value;
        public T this[int i]
        {
            get => _value;
            set => _value = value;
        }
    }

    public sealed class TextBox<T> where T : IComparable
    {
        public static int Conversions;
        private readonly T _value;
        public TextBox(T value) => _value = value;
        public static implicit operator Box<object>(TextBox<T> source)
        {
            Conversions++;
            return new Box<object>(source._value);
        }
    }

    public static class Api
    {
        public static TextBox<string> MakeText() => new TextBox<string>("hi");
    }
}
`
        const appSource = `using System;
using ExtUserConvBox6427;

namespace CallerUserConvBox6427
{
    public static class Runner
    {
        private static string F(Box<object> b)
        {
            b[0] = null;
            return b[0] == null ? "nil" : "ok";
        }

        public static string Run()
        {
            var r1 = F(Api.MakeText());
            Box<object> local = Api.MakeText();
            local = Api.MakeText();
            var r2 = F(local);
            return r1 + "|" + r2 + "|" + TextBox<string>.Conversions;
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExtUserConvBox6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "CallerUserConvBox6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-user-conv-box", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtUserConvBox6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CallerUserConvBox6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("nil|nil|3", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func ImmutableArraySelectDefaultNullableValueType_StillBridgesWithCastUp() {
        const source = `#nullable enable
using System;
using System.Collections.Immutable;
using System.Linq;

namespace ImmutableDefaultNullableInt6427
{
    public static class Runner
    {
        private static string Consume(ImmutableArray<object?> items) => items.Length.ToString();

        public static string Run()
        {
            ImmutableArray<object> values = Enumerable.Select<int, object>(Array.Empty<int>(), _ => default(int?)).ToImmutableArray();
            return Consume(values);
        }
    }
}
`
        let project = LoadProject(source, "ImmutableDefaultNullableInt6427", NullableContextOptions.Enable, nil)
        let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})
        Assert.Contains("CastUp", printed, StringComparison.Ordinal)

        let workDir = Path.Combine(
            AppContext.BaseDirectory,
            "issue-6427-imm-nullable-int",
            Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(workDir)
        try {
            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "ImmutableDefaultNullableInt6427", fullApp, Array.Empty[string]())
            let verified = IlVerifyRunner().Verify(appDll, Array.Empty[string]())
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("0", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func WidenedIListParameter_CalledWithMetadataArray_BridgesZeroCopyAndPreservesMutation() {
        const source = `using System;
using System.Collections.Generic;

namespace IListMetaArray6427
{
    public static class Runner
    {
        private static string Missing() => null;

        private static int F(IList<string> xs)
        {
            xs[0] = Missing();
            return xs[0] == null ? xs.Count : -1;
        }

        private static bool MutateAndCheckIdentity(IList<string> xs, object original)
        {
            xs[0] = Missing();
            return xs[0] == null && ReferenceEquals(xs, original);
        }

        public static string Run()
        {
            var directCount = F(Environment.GetCommandLineArgs());
            IList<string> xs = Environment.GetCommandLineArgs();
            xs = Environment.GetCommandLineArgs();
            var same = MutateAndCheckIdentity(xs, xs);
            return (directCount >= 1) + "|" + same + "|" + (xs[0] == null);
        }
    }
}
`
        let project = LoadProject(source, "IListMetaArray6427", NullableContextOptions.Disable, nil)
        let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-ilist-array", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "IListMetaArray6427", fullApp, Array.Empty[string]())
            let verified = IlVerifyRunner().Verify(appDll, Array.Empty[string]())
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("True|True|True", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func WidenedListParameter_CalledWithDerivedMetadataList_BridgesZeroCopyAndPreservesMutation() {
        const externalSource = `#nullable enable
using System.Collections.Generic;

namespace ExtDerivedList6427
{
    public sealed class DerivedList<T> : List<T>
    {
        public DerivedList(IEnumerable<T> items) : base(items) { }
    }

    public static class Api
    {
        public static DerivedList<string> MakeDerived() => new DerivedList<string>(new[] { "a", "b" });
    }
}
`
        const appSource = `using System;
using System.Collections.Generic;
using ExtDerivedList6427;

namespace CallerDerivedList6427
{
    public static class Runner
    {
        private static string Missing() => null;

        private static int F(List<string> xs)
        {
            xs[0] = Missing();
            return xs[0] == null ? xs.Count : -1;
        }

        private static bool MutateAndCheckIdentity(List<string> xs, object original)
        {
            xs[0] = Missing();
            return xs[0] == null && ReferenceEquals(xs, original);
        }

        public static string Run()
        {
            var directCount = F(Api.MakeDerived());
            List<string> list = Api.MakeDerived();
            list = Api.MakeDerived();
            var same = MutateAndCheckIdentity(list, list);
            return directCount + "|" + same + "|" + (list[0] == null);
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExtDerivedList6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "CallerDerivedList6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-derived-list", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtDerivedList6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CallerDerivedList6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("2|True|True", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func WidenedArrayParameter_ForwardedToFixedExternalArray_PreservesEarlyNullAndIdentity() {
        const externalSource = `#nullable enable
namespace ExtFixedArray6427
{
    public static class External
    {
        public static int Count(string[] xs) => xs.Length;
        public static bool SameIdentity(string[] xs, object original) => ReferenceEquals(xs, original);
    }
}
`
        const appSource = `using System;
using ExtFixedArray6427;

namespace CallerFixedArray6427
{
    public static class Runner
    {
        private static string Missing() => null;

        private static int F(string[] xs, bool writeNull)
        {
            if (writeNull)
            {
                xs[0] = Missing();
            }
            if (xs[0] == null)
            {
                return xs.Length;
            }
            return External.Count(xs);
        }

        private static bool CheckIdentity(string[] xs, bool writeNull)
        {
            if (writeNull)
            {
                xs[0] = Missing();
            }
            if (xs[0] == null)
            {
                return External.SameIdentity(xs, xs);
            }
            return External.SameIdentity(xs, xs);
        }

        public static string Run()
        {
            var a = new[] { "x", "y" };
            var b = new[] { "x", "y", "z" };
            var c = new[] { "p", "q" };
            return F(a, true) + "|" + F(b, false) + "|" + CheckIdentity(c, true);
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExtFixedArray6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "CallerFixedArray6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-ext-arr", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtFixedArray6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CallerFixedArray6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("2|3|True", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func TaggedNullableSubclassOfList_BridgesProjectedListElementInCallAndStores() {
        const externalSource = `#nullable enable
using System.Collections.Generic;

namespace ExtTaggedList6427
{
    public sealed class Tagged<T> : List<string>
    {
        public T Tag { get; }
        public Tagged(T tag, params string[] items) : base(items) => Tag = tag;
    }

    public static class Api
    {
        public static Tagged<object?> Make() => new Tagged<object?>(null, "a", "b");
    }
}
`
        const appSource = `using System;
using System.Collections.Generic;
using ExtTaggedList6427;

namespace CallerTaggedList6427
{
    public static class Runner
    {
        private static string Missing() => null;

        private static string F(List<string> xs, object original)
        {
            xs[0] = Missing();
            return (xs[0] == null ? "nil" : "ok") + ":" + xs.Count + ":" + object.ReferenceEquals(xs, original);
        }

        public static string Run()
        {
            var t1 = Api.Make();
            var r1 = F(t1, t1);
            var mutated1 = t1[0] == null;

            var t2 = Api.Make();
            List<string> local = t2;
            var r2 = F(local, t2);
            var mutated2 = t2[0] == null;

            var t3 = Api.Make();
            local = t3;
            var r3 = F(local, t3);
            var mutated3 = t3[0] == null;

            return r1 + "|" + r2 + "|" + r3 + "|" + mutated1 + "|" + mutated2 + "|" + mutated3;
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExtTaggedList6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "CallerTaggedList6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-tagged-list", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtTaggedList6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CallerTaggedList6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("nil:2:True|nil:2:True|nil:2:True|True|True|True", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func NullAcceptingUserDefinedConversions_DoNotAssertNullInputForArrayAndListTargets() {
        const externalSource = `#nullable enable
using System.Collections.Generic;

namespace ExtNullConv6427
{
    public sealed class Source
    {
        public static int NullArrayConversions;
        public static int NullListConversions;
        public string Text { get; }
        public Source(string text) => Text = text;

        public static implicit operator string[](Source? s)
        {
            if (s == null) NullArrayConversions++;
            return new[] { s?.Text ?? "from-null-arr" };
        }

        public static implicit operator List<string>(Source? s)
        {
            if (s == null) NullListConversions++;
            return new List<string> { s?.Text ?? "from-null-list" };
        }
    }
}
`
        const appSource = `using System;
using System.Collections.Generic;
using ExtNullConv6427;

namespace CallerNullConv6427
{
    public static class Runner
    {
        private static Source MaybeSource() => null;

        private static string FArr(string[] xs)
        {
            var initial = xs[0];
            xs[0] = null;
            return initial + ":" + (xs[0] == null ? "nil" : "ok");
        }

        private static string FList(List<string> xs)
        {
            var initial = xs[0];
            xs[0] = null;
            return initial + ":" + (xs[0] == null ? "nil" : "ok");
        }

        public static string Run()
        {
            var rArr1 = FArr(MaybeSource());
            string[] localArr = MaybeSource();
            var rArr2 = FArr(localArr);
            localArr = MaybeSource();
            var rArr3 = FArr(localArr);

            var rList1 = FList(MaybeSource());
            List<string> localList = MaybeSource();
            var rList2 = FList(localList);
            localList = MaybeSource();
            var rList3 = FList(localList);

            return rArr1 + "|" + rArr2 + "|" + rArr3 + "|" + rList1 + "|" + rList2 + "|" + rList3 + "|" + Source.NullArrayConversions + "|" + Source.NullListConversions;
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExtNullConv6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "CallerNullConv6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-null-conv", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtNullConv6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CallerNullConv6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal(
                "from-null-arr:nil|from-null-arr:nil|from-null-arr:nil|from-null-list:nil|from-null-list:nil|from-null-list:nil|3|3",
                output
            )
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func NestedGenericContainerIndexerWrite_DoesNotWidenOuterTypeArgument() {
        const externalSource = `#nullable enable
namespace ExtNestedCell6427
{
    public sealed class Outer<T>
    {
        public sealed class Cell<U>
        {
            private U? _value;
            public U? this[int i]
            {
                get => _value;
                set => _value = value;
            }
        }
    }

    public static class Api
    {
        public static Outer<string>.Cell<object> Make() => new Outer<string>.Cell<object>();
    }
}
`
        const appSource = `using System;
using ExtNestedCell6427;

namespace CallerNestedCell6427
{
    public static class Runner
    {
        private static int F(Outer<string>.Cell<object> cell)
        {
            cell[0] = null;
            return cell[0] == null ? 1 : 0;
        }

        public static string Run()
        {
            var c = Api.Make();
            return F(c).ToString();
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExtNestedCell6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "CallerNestedCell6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        // Outer<string>'s type argument at flattened position 0 must NOT be widened to `string?`.
        Assert.DoesNotContain("Outer[string?]", appPrinted)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-nested-cell", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtNestedCell6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CallerNestedCell6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("1", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func ExistingUnsafeAsDifferentTypeArgument_StillAppliesConversionAndBridge() {
        const externalSource = `#nullable enable
using System;

namespace ExtUnsafeAsDiffArg6427
{
    public sealed class Box<T>
    {
        public static int Conversions;
        private T _v;
        public Box(T v) => _v = v;
        public T this[int i]
        {
            get => _v;
            set => _v = value;
        }

        public static implicit operator Box<object>(Box<T>? source)
        {
            Conversions++;
            return new Box<object>(source != null ? (object)(source._v ?? (object)"null-elem") : "null-box");
        }
    }

    public static class Api
    {
        public static object MakeBoxObj() => new Box<string?>("hi");
    }
}
`
        const appSource = `using System;
using System.Runtime.CompilerServices;
using ExtUnsafeAsDiffArg6427;

namespace CallerUnsafeAsDiffArg6427
{
    public static class Runner
    {
        private static string F(Box<object> b)
        {
            b[0] = null;
            return b[0] == null ? "nil" : "ok";
        }

        public static string Run()
        {
            var obj = Api.MakeBoxObj();
            var r1 = F(Unsafe.As<Box<string?>>(obj));
            Box<object> local = Unsafe.As<Box<string?>>(obj);
            var r2 = F(local);
            local = Unsafe.As<Box<string?>>(obj);
            var r3 = F(local);
            return r1 + "|" + r2 + "|" + r3 + "|" + Box<string?>.Conversions;
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExtUnsafeAsDiffArg6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "CallerUnsafeAsDiffArg6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(
            AppContext.BaseDirectory,
            "issue-6427-unsafe-as-diff-arg",
            Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(workDir)
        try {
            let extDll = Path.Combine(workDir, "ExtUnsafeAsDiffArg6427.dll")
            let emitResult = extProject.Compilation.Emit(extDll)
            Assert.True(emitResult.Success, string.Join(Environment.NewLine, emitResult.Diagnostics))
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CallerUnsafeAsDiffArg6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("nil|nil|nil|3", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func WidenedStringArray_ForwardedToCovariantExternalObjectArrayAndIList_PreservesIdentity() {
        const externalSource = `#nullable enable
using System.Collections.Generic;

namespace ExtCovariantArr6427
{
    public static class External
    {
        public static int CountArray(object[] xs) => xs.Length;
        public static int CountIList(IList<object> xs) => xs.Count;
        public static bool SameArray(object[] xs, object original) => object.ReferenceEquals(xs, original);
        public static bool SameIList(IList<object> xs, object original) => object.ReferenceEquals(xs, original);
    }
}
`
        const appSource = `using System;
using ExtCovariantArr6427;

namespace CallerCovariantArr6427
{
    public static class Runner
    {
        private static string Missing() => null;

        private static string Forward(string[] xs, bool writeNull)
        {
            if (writeNull)
            {
                xs[0] = Missing();
            }
            var c1 = External.CountArray(xs);
            var c2 = External.CountIList(xs);
            var s1 = External.SameArray(xs, xs);
            var s2 = External.SameIList(xs, xs);
            return c1 + ":" + c2 + ":" + s1 + ":" + s2;
        }

        public static string Run()
        {
            var a = new[] { "x", "y" };
            var b = new[] { "x", "y", "z" };
            return Forward(a, true) + "|" + Forward(b, false);
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExtCovariantArr6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "CallerCovariantArr6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-covariant-arr", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtCovariantArr6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CallerCovariantArr6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("2:2:True:True|3:3:True:True", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func ReorderedNamedSelectArgumentsToImmutableArray_OmitsRedundantCastUp() {
        const source = `using System;
using System.Collections.Generic;
using System.Collections.Immutable;
using System.Linq;

namespace ReorderedSelect6427
{
    public sealed class FieldItem
    {
        public bool IsImplicit { get; }
        public string Name { get; }
        public FieldItem(bool isImplicit, string name)
        {
            IsImplicit = isImplicit;
            Name = name;
        }
    }

    public static class Runner
    {
#nullable enable
        private static string Format(ImmutableArray<string?> names)
        {
            return names.Length + ":" + (names[0] == null ? "nil" : names[0]) + ":" + (names[1] == null ? "nil" : names[1]);
        }
#nullable disable

        public static string Run()
        {
            IEnumerable<FieldItem> seqItems = new[] { new FieldItem(true, "a"), new FieldItem(false, "b") };
            var names = Enumerable.Select(selector: (FieldItem e) => e.IsImplicit ? null : e.Name, source: seqItems).ToImmutableArray();
            return Format(names);
        }
    }
}
`
        let project = LoadProject(source, "ReorderedSelect6427", NullableContextOptions.Disable, nil)
        let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})
        Assert.DoesNotContain(".CastUp", printed, StringComparison.Ordinal)
        let workDir = Path.Combine(
            AppContext.BaseDirectory,
            "issue-6427-reordered-select",
            Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(workDir)
        try {
            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "ReorderedSelect6427", fullApp, Array.Empty[string]())
            let verified = IlVerifyRunner().Verify(appDll, Array.Empty[string]())
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("2:nil:b", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func DefaultStructWithImplicitConversionToList_BridgesInCallAndStores() {
        const externalSource = `#nullable enable
using System.Collections.Generic;

namespace ExtDefaultStructConv6427
{
    public struct Source
    {
        public static int Conversions;
        public static implicit operator List<string>(Source s)
        {
            Conversions++;
            return new List<string> { "from-default" };
        }
    }
}
`
        const appSource = `using System;
using System.Collections.Generic;
using ExtDefaultStructConv6427;

namespace CallerDefaultStructConv6427
{
    public static class Runner
    {
        private static string F(List<string> xs)
        {
            var initial = xs[0];
            xs[0] = null;
            return initial + ":" + (xs[0] == null ? "nil" : "ok");
        }

        public static string Run()
        {
            var r1 = F(default(Source));
            List<string> local = default(Source);
            var r2 = F(local);
            local = default(Source);
            var r3 = F(local);
            return r1 + "|" + r2 + "|" + r3 + "|" + Source.Conversions;
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExtDefaultStructConv6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "CallerDefaultStructConv6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(
            AppContext.BaseDirectory,
            "issue-6427-default-struct-conv",
            Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtDefaultStructConv6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CallerDefaultStructConv6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("from-default:nil|from-default:nil|from-default:nil|3", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func NewFixedBaseStringListConstruction_BridgesZeroCopyInCallAndStores() {
        const externalSource = `#nullable enable
using System.Collections.Generic;

namespace ExtNewStringList6427
{
    public sealed class StringList : List<string>
    {
        public StringList() : base(new[] { "a", "b" }) { }
    }
}
`
        const appSource = `using System;
using System.Collections.Generic;
using ExtNewStringList6427;

namespace CallerNewStringList6427
{
    public static class Runner
    {
        private static string Missing() => null;

        private static string F(List<string> xs)
        {
            xs[0] = Missing();
            return (xs[0] == null ? "nil" : "ok") + ":" + xs.Count + ":" + (xs is StringList);
        }

        public static string Run()
        {
            var r1 = F(new StringList());
            List<string> local = new StringList();
            var r2 = F(local);
            local = new StringList();
            var r3 = F(local);
            return r1 + "|" + r2 + "|" + r3;
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExtNewStringList6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "CallerNewStringList6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-new-string-list", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtNewStringList6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CallerNewStringList6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("nil:2:True|nil:2:True|nil:2:True", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func InlineSelectToArrayIntoExternalArraySink_PreservesNullWithoutThrowing() {
        const externalSource = `#nullable enable
namespace ExtInlineArrSink6427
{
    public static class External
    {
        public static int Count(string[] items) => items.Length;
    }
}
`
        const appSource = `using System;
using System.Linq;
using ExtInlineArrSink6427;

namespace CallerInlineArrSink6427
{
    public static class Runner
    {
        private static string Missing(string s) => null;

        public static string Run()
        {
            var inputs = new[] { "a" };
            return External.Count(inputs.Select(Missing).ToArray()).ToString();
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExtInlineArrSink6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "CallerInlineArrSink6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-inline-arr-sink", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtInlineArrSink6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CallerInlineArrSink6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("1", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func OtherUnsafeAsReturningNonNullArray_StillBridgesToWidenedArrayLocal() {
        const externalSource = `#nullable enable
namespace OtherUnsafe6427
{
    public static class Unsafe
    {
        public static string[] As<T>() => new[] { "a", "b" };
    }
}
`
        const appSource = `using System;
using OtherUnsafe6427;

namespace CallerOtherUnsafe6427
{
    public static class Runner
    {
        private static string Missing() => null;

        private static string F(string[] xs)
        {
            xs[0] = Missing();
            return (xs[0] == null ? "nil" : "ok") + ":" + xs.Length;
        }

        public static string Run()
        {
            string[] local = Unsafe.As<string?[]>();
            var r1 = F(local);
            local = Unsafe.As<string?[]>();
            var r2 = F(local);
            return r1 + "|" + r2;
        }
    }
}
`
        let extProject = LoadProject(externalSource, "OtherUnsafe6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "CallerOtherUnsafe6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-other-unsafe-as", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "OtherUnsafe6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CallerOtherUnsafe6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("nil:2|nil:2", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func NullableStringArrayIntoWidenedIListOfObject_BridgesZeroCopyInCallAndStores() {
        const source = `using System;
using System.Collections.Generic;

namespace CovariantIListObj6427
{
    public static class Runner
    {
        private static string F(IList<object> xs, object original)
        {
            xs[0] = null;
            return xs.Count + ":" + (xs[0] == null ? "nil" : "ok") + ":" + object.ReferenceEquals(xs, original);
        }

        public static string Run()
        {
            string[] values = new string[] { null, "b" };
            var r1 = F(values, values);
            IList<object> list = values;
            var r2 = F(list, values);
            list = values;
            list[0] = null;
            var r3 = F(list, values);
            return r1 + "|" + r2 + "|" + r3;
        }
    }
}
`
        let project = LoadProject(source, "CovariantIListObj6427", NullableContextOptions.Disable, nil)
        let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})
        let workDir = Path.Combine(
            AppContext.BaseDirectory,
            "issue-6427-covariant-ilist-obj",
            Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(workDir)
        try {
            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CovariantIListObj6427", fullApp, Array.Empty[string]())
            let verified = IlVerifyRunner().Verify(appDll, Array.Empty[string]())
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("2:nil:True|2:nil:True|2:nil:True", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func MetadataNullableStringArrayIntoWidenedObjectArray_PreservesNullableElementsInCallAndStores() {
        const externalSource = `#nullable enable
namespace ExtNullableArrToObj6427
{
    public static class Api
    {
        public static string?[] Make() => new string?[] { null, "b" };
    }
}
`
        const appSource = `using System;
using ExtNullableArrToObj6427;

namespace CallerNullableArrToObj6427
{
    public static class Runner
    {
        private static string F(object[] xs)
        {
            xs[0] = null;
            return xs.Length + ":" + (xs[0] == null ? "nil" : "ok");
        }

        public static string Run()
        {
            var r1 = F(Api.Make());
            object[] items = Api.Make();
            var r2 = F(items);
            items = Api.Make();
            items[0] = null;
            var r3 = F(items);
            return r1 + "|" + r2 + "|" + r3;
        }
    }
}
`
        let extProject = LoadProject(externalSource, "ExtNullableArrToObj6427", NullableContextOptions.Enable, nil)
        let extRef = EmitPeReference(extProject)
        let appProject = LoadProject(
            appSource,
            "CallerNullableArrToObj6427",
            NullableContextOptions.Disable,
            []MetadataReference{extRef}
        )

        let siblings = []CSharpCompilation{extProject.Compilation, appProject.Compilation}
        let extPrinted = TranslateSingle(extProject, siblings)
        let appPrinted = TranslateSingle(appProject, siblings)

        let workDir = Path.Combine(
            AppContext.BaseDirectory,
            "issue-6427-nullable-arr-to-obj",
            Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(workDir)
        try {
            let extDll = CompileLibrary(workDir, "ExtNullableArrToObj6427", extPrinted, Array.Empty[string]())
            let fullApp = appPrinted + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CallerNullableArrToObj6427", fullApp, []string{extDll})
            let verified = IlVerifyRunner().Verify(appDll, []string{extDll})
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("2:nil|2:nil|2:nil", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func WidenedNullableStringArrayCoalescedWithObjectArray_PreservesOuterNullability() {
        const source = `using System;

namespace CoalesceCovariantArr6427
{
    public static class Runner
    {
        private static string Pick(string[] xs)
        {
            if (xs != null)
            {
                xs[0] = null;
            }
            object[] result = xs ?? new object[] { "fallback" };
            return result.Length + ":" + (result[0] == null ? "nil" : result[0].ToString());
        }

        public static string Run()
        {
            return Pick(new[] { "a", "b" }) + "|" + Pick(null);
        }
    }
}
`
        let project = LoadProject(source, "CoalesceCovariantArr6427", NullableContextOptions.Disable, nil)
        let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})
        Assert.True(printed.Contains("Unsafe.As[[]?object?](xs)", StringComparison.Ordinal), printed)
        let workDir = Path.Combine(
            AppContext.BaseDirectory,
            "issue-6427-coalesce-covariant-arr",
            Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(workDir)
        try {
            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CoalesceCovariantArr6427", fullApp, Array.Empty[string]())
            let verified = IlVerifyRunner().Verify(appDll, Array.Empty[string]())
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("2:nil|1:fallback", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func CollectionExpressionConditionalArmWithNullableElementAndSpread_PreservesNullWithoutThrowing() {
        const source = `using System;

namespace CondCollExpr6427
{
    public static class Runner
    {
        private static string Missing() => null;

        private static string PickElement(bool flag)
        {
            string[] xs = flag ? Environment.GetCommandLineArgs() : [Missing()];
            return xs[0] == null ? "nil" : "non-nil";
        }

        private static string PickSpread(bool flag)
        {
            var nullableArr = new string[] { null };
            string[] xs = flag ? Environment.GetCommandLineArgs() : [..nullableArr];
            return xs[0] == null ? "nil" : "non-nil";
        }

        private static string PickAnnotatedSpread(bool flag)
        {
#nullable enable annotations
            string?[] nullableArr = new string?[] { null };
#nullable disable
            string[] xs = flag ? Environment.GetCommandLineArgs() : [..nullableArr];
            return xs[0] == null ? "nil" : "non-nil";
        }

        public static string Run() =>
            PickElement(false) + "|" + PickElement(true) + "|" +
            PickSpread(false) + "|" + PickSpread(true) + "|" +
            PickAnnotatedSpread(false) + "|" + PickAnnotatedSpread(true);
    }
}
`
        let project = LoadProject(source, "CondCollExpr6427", NullableContextOptions.Disable, nil)
        let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-cond-collexpr", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CondCollExpr6427", fullApp, Array.Empty[string]())
            let verified = IlVerifyRunner().Verify(appDll, Array.Empty[string]())
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("nil|non-nil|nil|non-nil|nil|non-nil", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    @Fact
    func ParenthesizedConditionalArrayLiteralArm_PreservesNullWithoutThrowing() {
        const source = `using System;

namespace CondParenArm6427
{
    public static class Runner
    {
        private static string Missing() => null;

        private static string PickFalse(bool flag)
        {
            var xs = flag ? Environment.GetCommandLineArgs() : (new[] { Missing() });
            return xs[0] == null ? "nil" : "non-nil";
        }

        private static string PickTrue(bool flag)
        {
            var xs = flag ? (new[] { Missing() }) : Environment.GetCommandLineArgs();
            return xs[0] == null ? "nil" : "non-nil";
        }

        public static string Run() => PickFalse(false) + "|" + PickFalse(true) + "|" + PickTrue(true) + "|" + PickTrue(false);
    }
}
`
        let project = LoadProject(source, "CondParenArm6427", NullableContextOptions.Disable, nil)
        let printed = TranslateSingle(project, []CSharpCompilation{project.Compilation})

        let workDir = Path.Combine(AppContext.BaseDirectory, "issue-6427-cond-paren", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(workDir)
        try {
            let fullApp = printed + Environment.NewLine + "Console.WriteLine(Runner.Run())" + Environment.NewLine
            let appDll = CompileExe(workDir, "CondParenArm6427", fullApp, Array.Empty[string]())
            let verified = IlVerifyRunner().Verify(appDll, Array.Empty[string]())
            Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
            Assert.Empty(verified.Errors)
            let output = Encoding
                .UTF8
                .GetString(LiteralConstructionRuntimeParity.RunDotnet([]string{appDll}, fullApp))
                .Trim()
            Assert.Equal("nil|non-nil|nil|non-nil", output)
        } finally {
            Directory.Delete(workDir, recursive: true)
        }
    }

    shared {
        private func EmitCSharpAssembly(
            source string,
            assemblyName string,
            outputPath string,
            extraReferences IReadOnlyList[MetadataReference],
            allowUnsafe bool
        ) {
            let tree = CSharpSyntaxTree.ParseText(source)
            let references = CSharpProjectLoader.RuntimeReferences().Concat(extraReferences).ToList()
            let compilation = CSharpCompilation.Create(
                assemblyName,
                []SyntaxTree{tree},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, allowUnsafe: allowUnsafe)
            )
            let emit = compilation.Emit(outputPath)
            Assert.True(
                emit.Success,
                "C# emit failed for $assemblyName: " + string.Join(Environment.NewLine, emit.Diagnostics)
            )
        }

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

        private func CompileLibrary(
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
                "/target:library",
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
