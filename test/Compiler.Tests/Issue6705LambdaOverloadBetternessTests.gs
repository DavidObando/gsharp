// <copyright file="Issue6705LambdaOverloadBetternessTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Tests
import System
import Xunit

// Issue #6705: C#'s better conversion from a lambda compares the delegate return types
// (better conversion target, including nullable underlying types; non-void beats void).
open class Issue6705LambdaOverloadBetternessTests {
    const ImportedApi = `namespace Betterness6705 {
    using System;
    using System.Threading.Tasks;
    public static class Api {
        public static string M(Func<uint, long?> f) => "long? " + f(5);
        public static string M(Func<uint, ulong?> f) => "ulong? " + f(5);
        public static string N(Func<uint, long> f) => "long " + f(5);
        public static string N(Func<uint, ulong> f) => "ulong " + f(5);
        public static string G(Func<uint, long> f) => "long";
        public static string G(Func<uint, long?> f) => "long?";
        public static string H(Func<uint, long> f) => "func";
        public static string H(Action<uint> f) => "action";
        public static string F(Func<uint, float?> f) => "float?";
        public static string F(Func<uint, decimal?> f) => "decimal?";
        public static string C(Func<Task<int>> f) => "Task<int>";
        public static string C(Func<ValueTask<int>> f) => "ValueTask<int>";
    }
}`

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ImportedOverloads_RankLambdaByDelegateReturn(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(ImportedApi, "Betterness6705")
        let consumer = fixture.Compile(`import System
import Betterness6705
Console.WriteLine(Api.M((x uint32) -> x))
Console.WriteLine(Api.N((x uint32) -> x))
Console.WriteLine(Api.G((x uint32) -> x))
Console.WriteLine(Api.H((x uint32) -> x))`, "betterness6705consumer", true, "/r:" + producer)
        Assert.Equal("long? 5\nlong 5\nlong\nfunc\n", fixture.Run(consumer))
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ImportedOverloads_IncomparableReturns_AreAmbiguous(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.CompileCSharp(ImportedApi, "Betterness6705")
        // Roslyn: CS0121 for both, since neither return (awaited) type is the better conversion target.
        for call in[]string{"Api.F((x uint32) -> x)", "Api.C(async () -> { return 7 })"} {
            let (code, output) = fixture.TryCompile(
                "import Betterness6705\nlet r = " + call,
                "betterness6705ambiguous",
                false,
                "/r:" + producer
            )
            Assert.NotEqual(0, code)
            Assert.Contains("ambiguous", output, StringComparison.OrdinalIgnoreCase)
        }
    }

    @Fact
    func SourceOverloads_RankLambdaByDelegateReturn_InEitherDeclarationOrder() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let consumer = fixture.Compile(`import System
import System.Threading.Tasks
func M(f Func[uint32, int64?]) string -> "long? ${f(5u)}"
func M(f Func[uint32, uint64?]) string -> "ulong? ${f(5u)}"
func N(f Func[uint32, uint64]) string -> "ulong ${f(5u)}"
func N(f Func[uint32, int64]) string -> "long ${f(5u)}"
func G(f Func[uint32, int64?]) string -> "long?"
func G(f Func[uint32, int64]) string -> "long"
func H(f Action[uint32]) string -> "action"
func H(f Func[uint32, int64]) string -> "func"
func K(f ()->Task[uint64?]) string -> "Task[uint64?]"
func K(f ()->Task[int64?]) string -> "Task[int64?]"
Console.WriteLine(M((x uint32) -> x))
Console.WriteLine(N((x uint32) -> x))
Console.WriteLine(G((x uint32) -> x))
Console.WriteLine(H((x uint32) -> x))
Console.WriteLine(K(async () -> { return 7u }))`, "betterness6705source", true)
        Assert.Equal("long? 5\nlong 5\nlong\nfunc\nTask[int64?]\n", fixture.Run(consumer))
    }

    @Fact
    func SourceOverloads_IncomparableReturns_AreAmbiguous() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System
func F(f Func[uint32, float32?]) string -> "float?"
func F(f Func[uint32, decimal?]) string -> "decimal?"
let r = F((x uint32) -> x)`, "betterness6705sourceambiguous", false)
        Assert.NotEqual(0, code)
        Assert.Contains("ambiguous", output, StringComparison.OrdinalIgnoreCase)
    }
}
