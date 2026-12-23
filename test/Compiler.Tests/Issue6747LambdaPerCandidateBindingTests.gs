// <copyright file="Issue6747LambdaPerCandidateBindingTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Tests
import System
import Xunit

// Issues #6747 / #6748: overload resolution binds a lambda against each candidate's delegate, so an
// implicitly typed or async lambda selects the candidate C# selects and runs with that candidate's types.
open class Issue6747LambdaPerCandidateBindingTests {
    const ImportedApi = `namespace PerCandidate6747 {
    using System;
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
    }
}`

    // Each line is Roslyn's output for the same calls.
    const Expected = "M long? 5\nS string 2\nN long 5\nK long 7\nV ValueTask<long> 7\nA long? 4\nA long? 4\n"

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
Console.WriteLine(Api.A(async (x) -> { return x }))`, "percandidate6747consumer", true, "/r:" + producer)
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
Console.WriteLine(M(x -> x))
Console.WriteLine(S(s -> s.Length))
Console.WriteLine(N(x -> x))
Console.WriteLine(K(async () -> { return 7u }))
Console.WriteLine(V(async () -> { return 7u }))
Console.WriteLine(A(async (x uint32) -> { return x }))
Console.WriteLine(A(async (x) -> { return x }))`, "percandidate6747source", true)
        Assert.Equal(Expected, fixture.Run(consumer))
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func SyncLambdaReturningTask_DoesNotConvertAwaitedType(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(ImportedApi, "PerCandidate6747")
        // Roslyn: CS0121/CS1662, since a Task<uint> value does not convert to Task<long> or Task<ulong>.
        let (code, _) = fixture.TryCompile(
            "import System.Threading.Tasks\nimport PerCandidate6747\nlet r = Api.K(() -> Task.FromResult(7u))",
            "percandidate6747sync",
            false,
            "/r:" + producer
        )
        Assert.NotEqual(0, code)
    }
}
