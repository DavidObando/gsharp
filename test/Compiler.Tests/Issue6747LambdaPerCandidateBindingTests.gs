// <copyright file="Issue6747LambdaPerCandidateBindingTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Tests
import System
import System.IO
import System.Linq
import System.Threading
import Xunit

// Issues #6747 / #6748: overload resolution binds a lambda against each candidate's delegate, so an
// implicitly typed or async lambda selects the candidate C# selects and runs with that candidate's types.
open class Issue6747LambdaPerCandidateBindingTests {
    const ImportedApi = `namespace PerCandidate6747 {
    using System;
    using System.Collections.Generic;
    using System.Threading.Tasks;
    public static class Api {
        public static string M(Func<uint, long?> f) => "M long? " + f(5);
        public static string M(Func<uint, ulong?> f) => "M ulong? " + f(5);
        public static string S(Func<string, int> f) => "S string " + f("ab");
        public static string S(Func<int, int> f) => "S int " + f(3);
        public static string N(Func<uint, short> f) => "N short " + f(5);
        public static string N(Func<uint, long> f) => "N long " + f(5);
        public static string K(Func<Task<long>> f) => "K long " + f().Result;
        public static string K(Func<Task<ulong>> f) => "K ulong " + f().Result;
        public static string V(Func<ValueTask<long>> f) => "V ValueTask<long> " + f().Result;
        public static string V(Func<Task<ulong>> f) => "V Task<ulong> " + f().Result;
        public static string A(Func<uint, Task<long?>> f) => "A long? " + f(4).Result;
        public static string A(Func<uint, Task<ulong?>> f) => "A ulong? " + f(4).Result;
        public static string T(Action<uint> a) => "T void";
        public static string T(Func<uint, long> f) => "T long";
        public static string C(Func<Task<int>> f) => "C Task";
        public static string C(Func<ValueTask<int>> f) => "C ValueTask";
        public static string W(Func<int, ValueTask<int>> f) => "W " + f.Method.ReturnType.Name + " " + f(6).Result;
        public static string W(Func<int, Task<long>> f) => "W Task<long> " + f(6).Result;
        public static string P(Func<string, int> f, long n) => "P string " + f("abc");
        public static string P(Func<int, int> f, int n) => "P int " + f(n);
        public static string X(Action<int> a, Func<int, int> f) => "X AF";
        public static string X(Func<int, int> f, Action<int> a) => "X FA";
        public static string Y(Func<int, int> f, long n) => "Y IL";
        public static string Y(Func<int, long> f, int n) => "Y LI";
        public static string Z(Func<uint, long> f, int n) => "Z uint long " + f(5);
        public static string Z(Func<uint, ulong> f, int n) => "Z uint ulong " + f(5);
        public static string Z(Func<int, long> f, long n) => "Z int long " + f(5);
        public static string H<T>(T a, Func<string, int> f) => "H generic " + f("abc");
        public static string H(int a, Func<int, int> f) => "H int";
        public static string K<T>(T a, Func<uint, long> f) => "K generic long " + f(5);
        public static string K(int a, Func<uint, ulong> f) => "K ulong";
        public static string LG<T>(List<T> a, Func<int, long> f) => "LG generic";
        public static string LG(object a, Func<int, int> f) => "LG object";
        public static string LT<T>(T a, Func<int, long> f) => "LT generic";
        public static string LT(object a, Func<int, int> f) => "LT object";
        public static string L<T>(List<T> a, Func<int, T> f) => "L generic";
        public static string L(object a, Func<int, int> f) => "L object";
        public static string LN(List<long> a, Func<int, long> f) => "LN list";
        public static string LN(object a, Func<int, int> f) => "LN object";
        public static string F<T>(List<T> a, long b) => "F generic";
        public static string F(object a, int b) => "F object";
        public static int R(Func<int> f) => f();
        public static long R(Func<long> f) => f();
    }
}`

    // Each line is Roslyn's output for the same calls.
    const Expected = "M long? 5\nS string 2\nN long 5\nK long 7\nV ValueTask<long> 7\nA long? 4\nA long? 4\nT long\nT void\n"

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ImportedOverloads_BindLambdaAgainstEachCandidate(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(ImportedApi, "PerCandidate6747")
        let consumer = fixture.Compile(`import System
import PerCandidate6747
Console.WriteLine(Api.M(x -> x))
Console.WriteLine(Api.S(s -> s.Length))
Console.WriteLine(Api.N(x -> x))
Console.WriteLine(Api.K(async () -> { return 7u }))
Console.WriteLine(Api.V(async () -> { return 7u }))
Console.WriteLine(Api.A(async (x uint32) -> { return x }))
Console.WriteLine(Api.A(async (x) -> { return x }))
Console.WriteLine(Api.T(x -> { throw Exception() }))
Console.WriteLine(Api.T(x -> { for { break } }))`, "percandidate6747consumer", true, "/r:" + producer)
        Assert.Equal(Expected, fixture.Run(consumer))
    }

    @Fact
    func SourceOverloads_BindLambdaAgainstEachCandidate() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let consumer = fixture.Compile(`import System
import System.Threading.Tasks
func M(f Func[uint32, int64?]) string -> "M long? ${f(5u)}"
func M(f Func[uint32, uint64?]) string -> "M ulong? ${f(5u)}"
func S(f Func[string, int32]) string -> "S string ${f("ab")}"
func S(f Func[int32, int32]) string -> "S int ${f(3)}"
func N(f Func[uint32, int16]) string -> "N short ${f(5u)}"
func N(f Func[uint32, int64]) string -> "N long ${f(5u)}"
func K(f ()->Task[int64]) string -> "K long ${f().Result}"
func K(f ()->Task[uint64]) string -> "K ulong ${f().Result}"
func V(f ()->ValueTask[int64]) string -> "V ValueTask<long> ${f().Result}"
func V(f ()->Task[uint64]) string -> "V Task<ulong> ${f().Result}"
func A(f Func[uint32, Task[int64?]]) string -> "A long? ${f(4u).Result}"
func A(f Func[uint32, Task[uint64?]]) string -> "A ulong? ${f(4u).Result}"
func T(a Action[uint32]) string -> "T void"
func T(f Func[uint32, int64]) string -> "T long"
Console.WriteLine(M(x -> x))
Console.WriteLine(S(s -> s.Length))
Console.WriteLine(N(x -> x))
Console.WriteLine(K(async () -> { return 7u }))
Console.WriteLine(V(async () -> { return 7u }))
Console.WriteLine(A(async (x uint32) -> { return x }))
Console.WriteLine(A(async (x) -> { return x }))
Console.WriteLine(T(x -> { throw Exception() }))
Console.WriteLine(T(x -> { for { break } }))`, "percandidate6747source", true)
        Assert.Equal(Expected, fixture.Run(consumer))
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func SyncLambdaReturningTask_DoesNotConvertAwaitedType(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(ImportedApi, "PerCandidate6747")
        // Roslyn: CS1662, since a Task<uint> value does not convert to Task<long> or Task<ulong>.
        let (code, output) = fixture.TryCompile(
            "import System.Threading.Tasks\nimport PerCandidate6747\nlet r = Api.K(() -> Task.FromResult(7u))",
            "percandidate6747sync",
            true,
            "/r:" + producer
        )
        Assert.NotEqual(0, code)
        AssertDiagnosticAt(output, "(3,13,", "GS0267")
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ImportedAsyncLambda_TaskVersusValueTaskSameAwaitedType_IsAmbiguous(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(ImportedApi, "PerCandidate6747")
        // Roslyn: CS0121, since the lambda converts to both delegates and neither return type is better.
        let (code, output) = fixture.TryCompile(
            "import System\nimport PerCandidate6747\nlet r = Api.C(async () -> { return 7 })",
            "percandidate6747taskvaluetask",
            true,
            "/r:" + producer
        )
        Assert.NotEqual(0, code)
        AssertDiagnosticAt(output, "(3,13,", "GS0160")
    }

    @Fact
    func SourceAsyncLambda_TaskVersusValueTaskSameAwaitedType_IsAmbiguous() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System.Threading.Tasks
func C(f ()->Task[int32]) string -> "C Task"
func C(f ()->ValueTask[int32]) string -> "C ValueTask"
let r = C(async () -> { return 7 })`, "percandidate6747sourcetaskvaluetask", true)
        Assert.NotEqual(0, code)
        AssertDiagnosticAt(output, "(4,9,", "GS0160")
    }

    // The async lambda converts to its winner's ValueTask delegate itself, not to a Task-returning delegate.
    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ImportedAsyncLambda_BuildsSelectedValueTaskDelegate(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(ImportedApi, "PerCandidate6747")
        let consumer = fixture.Compile(`import System
import PerCandidate6747
Console.WriteLine(Api.W(async (x int32) -> { return x }))`, "percandidate6747valuetask", true, "/r:" + producer)
        Assert.Equal("W ValueTask`1 6\n", fixture.Run(consumer))
    }

    // A literal that binds only against one candidate keeps that candidate, whatever the other arguments prefer.
    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ImportedLambda_ApplicabilityPrecedesRankingOnOtherArguments(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(ImportedApi, "PerCandidate6747")
        let consumer = fixture.Compile(`import System
import PerCandidate6747
Console.WriteLine(Api.P(s -> s.Length, 0))`, "percandidate6747applicability", true, "/r:" + producer)
        Assert.Equal("P string 3\n", fixture.Run(consumer))
    }

    // Roslyn: CS0121, since the argument positions prefer different candidates.
    @Theory
    @InlineData("Api.X(x -> { throw Exception() }, y -> { throw Exception() })", MetadataModelMode.Mlc)
    @InlineData("Api.X(x -> { throw Exception() }, y -> { throw Exception() })", MetadataModelMode.Handles)
    @InlineData("Api.Y(x -> x, 0)", MetadataModelMode.Mlc)
    @InlineData("Api.Y(x -> x, 0)", MetadataModelMode.Handles)
    func ImportedLambda_CrossedPreferences_AreAmbiguous(call string, mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(ImportedApi, "PerCandidate6747")
        let (code, output) = fixture.TryCompile(
            "import System\nimport PerCandidate6747\nlet r = " + call,
            "percandidate6747crossed",
            true,
            "/r:" + producer
        )
        Assert.NotEqual(0, code)
        AssertDiagnosticAt(output, "(3,13,", "GS0160")
        Assert.DoesNotContain("GS0159", output)
    }

    // Better conversion from a lambda is pairwise: the int-parameter candidate loses on the other argument and does
    // not stop the uint pair from ranking by return type. Roslyn prints "Z uint long 5".
    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ImportedLambda_ThirdCandidateWithOtherParameters_KeepsPairwiseRanking(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(ImportedApi, "PerCandidate6747")
        let consumer = fixture.Compile(`import System
import PerCandidate6747
Console.WriteLine(Api.Z(x -> x, 0))`, "percandidate6747pairwise", true, "/r:" + producer)
        Assert.Equal("Z uint long 5\n", fixture.Run(consumer))
    }

    @Fact
    func SourceLambda_ThirdCandidateWithOtherParameters_KeepsPairwiseRanking() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let consumer = fixture.Compile(`import System
func Z(f Func[uint32, int64], n int32) string -> "Z uint long ${f(5u)}"
func Z(f Func[uint32, uint64], n int32) string -> "Z uint ulong ${f(5u)}"
func Z(f Func[int32, int64], n int64) string -> "Z int long ${f(5)}"
Console.WriteLine(Z(x -> x, 0))`, "percandidate6747pairwisesource", true)
        Assert.Equal("Z uint long 5\n", fixture.Run(consumer))
    }

    // A generic candidate closed by the other arguments takes part in per-candidate binding next to non-generic
    // ones. Roslyn prints "H generic 3" and "K generic long 5".
    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ImportedLambda_MixedGenericAndNonGenericCandidates_BindPerCandidate(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(ImportedApi, "PerCandidate6747")
        let consumer = fixture.Compile(`import System
import PerCandidate6747
Console.WriteLine(Api.H(1, x -> x.Length))
Console.WriteLine(Api.K(0, x -> x))`, "percandidate6747generic", true, "/r:" + producer)
        Assert.Equal("H generic 3\nK generic long 5\n", fixture.Run(consumer))
    }

    // A generic candidate ranks on the shape that the other arguments close, so each position prefers a different
    // candidate, and being generic only breaks a tie between the same argument targets. Roslyn: CS0121 for each
    // call.
    @Theory
    @InlineData("Api.LG(List[int64](), y -> y)", MetadataModelMode.Mlc)
    @InlineData("Api.LG(List[int64](), y -> y)", MetadataModelMode.Handles)
    @InlineData("Api.LT(List[int64](), y -> y)", MetadataModelMode.Mlc)
    @InlineData("Api.LT(List[int64](), y -> y)", MetadataModelMode.Handles)
    @InlineData("Api.L(List[int64](), y -> y)", MetadataModelMode.Mlc)
    @InlineData("Api.L(List[int64](), y -> y)", MetadataModelMode.Handles)
    @InlineData("Api.LN(List[int64](), y -> y)", MetadataModelMode.Mlc)
    @InlineData("Api.LN(List[int64](), y -> y)", MetadataModelMode.Handles)
    @InlineData("Api.F(List[int64](), 1)", MetadataModelMode.Mlc)
    @InlineData("Api.F(List[int64](), 1)", MetadataModelMode.Handles)
    func ImportedLambda_ClosedGenericCandidate_CrossedPreferences_AreAmbiguous(call string, mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(ImportedApi, "PerCandidate6747")
        let (code, output) = fixture.TryCompile(
            "import System.Collections.Generic\nimport PerCandidate6747\nlet r = " + call,
            "percandidate6747closedgeneric",
            true,
            "/r:" + producer
        )
        Assert.NotEqual(0, code)
        AssertDiagnosticAt(output, "(3,13,", "GS0160")
    }

    // Each nested literal binds once per target for the whole call, so the binds grow linearly with the depth.
    @Fact
    func SourceNestedLambdaOverloads_BindCountIsLinearInDepth() {
        let declarations = "func R(f Func[int32]) int32 -> f()\nfunc R(f Func[int64]) int64 -> f()\n"
        let shallow = CountNestedLiteralBinds(declarations, "R", 6, "")
        let deep = CountNestedLiteralBinds(declarations, "R", 12, "")
        Assert.True(deep <= 2 * shallow, "depth 6: ${shallow} binds, depth 12: ${deep} binds")
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ImportedNestedLambdaOverloads_BindCountIsLinearInDepth(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        let shallow = CountNestedLiteralBinds("import PerCandidate6747\n", "Api.R", 6, ImportedApi)
        let deep = CountNestedLiteralBinds("import PerCandidate6747\n", "Api.R", 12, ImportedApi)
        Assert.True(deep <= 2 * shallow, "depth 6: ${shallow} binds, depth 12: ${deep} binds")
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ImportedNestedNilLambdas_DoNotBindTheBodyForEachCandidate(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(`#nullable enable
namespace NestedNil {
    using System;
    public static class Api {
        public static string M(Func<object?> f) => throw new InvalidOperationException();
        public static string M(Func<string?> f) => f() == null ? "nil" : "wrong";
    }
}
`, "NestedNil")
        let CountBinds = func(depth int32) int32 {
            var expression = "Api.M(() -> nil)"
            for var i = 1; i < depth; i++ {
                expression = "Api.M(() -> {\n${expression}\nreturn nil\n})"
            }
            let name = "nestednil${depth}"
            let file = Path.Combine(fixture.Directory, name + ".gs")
            let binds = [1]int32
            LambdaBinder.LiteralBodyBound = (syntax LambdaExpressionSyntax) -> {
                if syntax.Location.FileName == file {
                    Interlocked.Increment(&binds[0])
                }
            }
            try {
                let program = fixture.Compile(
                    "import System\nimport NestedNil\nConsole.WriteLine(" + expression + ")",
                    name,
                    true,
                    "/r:" + producer
                )
                Assert.Equal("nil\n", fixture.Run(program))
            } finally {
                LambdaBinder.LiteralBodyBound = nil
            }
            return binds[0]
        }
        let shallow = CountBinds(3)
        let deep = CountBinds(4)
        Assert.True(shallow >= 3 && deep <= 2 * shallow + 2, "depth 3: ${shallow} binds, depth 4: ${deep} binds")
    }

    private func CountNestedLiteralBinds(prefix string, callee string, depth int32, csharp string) int32 {
        using let fixture = NativeSliceLanguageTests.Fixture()
        var extra = []string{}
        if csharp.Length > 0 {
            extra = []string{"/r:" + fixture.CompileCSharp(csharp, "PerCandidate6747")}
        }
        var expression = "0"
        for var i = 0; i < depth; i++ {
            expression = "${callee}(() -> ${expression} + 1)"
        }
        let name = "percandidate6747nested${depth}"
        let file = Path.Combine(fixture.Directory, name + ".gs")
        let binds = [1]int32
        LambdaBinder.LiteralBodyBound = (syntax LambdaExpressionSyntax) -> {
            if syntax.Location.FileName == file {
                Interlocked.Increment(&binds[0])
            }
        }
        try {
            let program = fixture.Compile(
                "import System\n" + prefix + "Console.WriteLine(" + expression + ")",
                name,
                true,
                extra
            )
            Assert.Equal("${depth}\n", fixture.Run(program))
        } finally {
            LambdaBinder.LiteralBodyBound = nil
        }
        return binds[0]
    }

    private func AssertDiagnosticAt(output string, location string, id string) {
        Assert.True(
            output
                .Split('\n')
                .Any(
                    (line string) -> line.Contains(location, StringComparison.Ordinal) &&
                        line.Contains("error " + id, StringComparison.Ordinal)
                ),
            output
        )
    }
}
