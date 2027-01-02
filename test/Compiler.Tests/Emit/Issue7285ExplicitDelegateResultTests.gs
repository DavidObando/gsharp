// <copyright file="Issue7285ExplicitDelegateResultTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import System
import System.Linq
import Xunit

/// Issue #7285: a lambda result converts to the result that explicit type arguments give an imported delegate.
/// @remarks Each expected output is the output of the C# form of the program (Roslyn, net10.0). C# rejects each
/// rejected call too.
open class Issue7285ExplicitDelegateResultTests {
    const Library string = `
using System;
using System.Linq.Expressions;
namespace Ng;
public static class G {
    public static R Z<R>(Func<R> f) => f();
    public static R X<T, R>(T x, Expression<Func<T, R>> f) => f.Compile()(x);
    public static R A<T, R>(T x, Func<T, R> f) => f(x);
    public static string P<T, R>(T x, Func<T, R> f) => "R";
    public static string P<T, R>(T x, Func<T, long> f) => "long";
}
`

    @Theory
    @InlineData("G.Z[uint8](() -> 7)")
    @InlineData("G.X[int32, uint8](3, (x int32) -> 7)")
    @InlineData("G.A[int32, uint8](3, (x int32) -> switch x { case 3: 7 default: 8 })")
    @InlineData("G.A[int32, uint8](3, (x int32) -> (switch x { case 3: 7 default: 8 }))")
    @InlineData("G.A[int32, uint8](3, (x int32) -> checked(switch x { case 3: 7 default: 8 }))")
    @InlineData("G.A[int32, uint8](3, (x int32) -> (unchecked((switch x { case 3: 7 default: 8 }))))")
    func ExplicitImportedDelegate_ConvertsTheLiteralResult(call string) {
        AssertPrints("Console.WriteLine($call)", "7\n")
    }

    /// The generic result is now applicable, and it is the better one, as in C#.
    @Fact
    func BranchyBody_PrefersTheExplicitResultToAWiderOne() {
        AssertPrints("Console.WriteLine(G.P[int32, uint8](3, (x int32) -> switch x { case 3: 7 default: 8 }))", "R\n")
    }

    /// `checked` around the `switch` does not change the choice.
    @Theory
    @InlineData("checked")
    @InlineData("unchecked")
    func CheckedSwitchBody_PrefersTheExplicitResult(context string) {
        AssertPrints(
            "Console.WriteLine(G.P[int32, uint8](3, (x int32) -> $context(switch x { case 3: 7 default: 8 })))",
            "R\n"
        )
    }

    /// The arms take the result of the target inside that context.
    @Theory
    @InlineData("checked", "overflow\n")
    @InlineData("unchecked", "44\n")
    func CheckedSwitchBody_ConvertsTheArmsInItsContext(context string, expected string) {
        AssertPrints(
            "var big = 300\n" +
                "try {\n" +
                "    Console.WriteLine(G.A[int32, uint8](3, (x int32) -> $context(switch x { case 3: uint8(big) default: 8 })))\n" +
                "} catch (e OverflowException) {\n" +
                "    Console.WriteLine(\"overflow\")\n" +
                "}",
            expected
        )
    }

    /// An `if` body does not become applicable by its constants. C# picks `long` for the ternary form too.
    @Fact
    func IfBody_KeepsTheWiderOverload() {
        AssertPrints("Console.WriteLine(G.P[int32, uint8](3, (x int32) -> if x == 3 { 7 } else { 8 }))", "long\n")
    }

    /// A constant in an expression tree has the result type, as in C#. No `Convert` node surrounds it.
    @Fact
    func ExpressionTreeConstant_HasTheResultType() {
        AssertPrints(`let e Expression[Func[int32, uint8]] = (x int32) -> 7
Console.WriteLine(e.Body.NodeType.ToString() + " " + e.Body.Type.ToString())`, "Constant System.Byte\n")
    }

    /// Only a literal converts by value.
    @Theory
    @InlineData("G.Z[uint8](() -> 300)", "GS0159")
    @InlineData("G.Z[uint8](stored)", "GS0159")
    @InlineData("G.Z[uint8](() -> v)", "GS0159")
    @InlineData("G.A[int32, uint8](3, (x int32) -> switch x { case 3: 300 default: 8 })", "GS0159")
    @InlineData("G.A[int32, uint8](3, (x int32) -> switch x { case 3: x default: 8 })", "GS0159")
    @InlineData("G.X[int32, uint8](3, (x int32) -> 300)", "GS0159")
    func ValueThatDoesNotFit_IsRejected(call string, diagnostic string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let args = References(fixture, out var _)
        let (code, output) = fixture.TryCompile(
            "import System\nimport Ng\nlet stored = () -> 7\nvar v = 7\nConsole.WriteLine($call)\n",
            "Rejected",
            true,
            args
        )
        Assert.NotEqual(0, code)
        Assert.Contains("Rejected.gs(5,", output, StringComparison.Ordinal)
        Assert.Contains("error $diagnostic", output, StringComparison.Ordinal)
    }

    private func AssertPrints(statements string, expected string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let args = References(fixture, out var library)
        let app = fixture.Compile(
            "import System\nimport System.Linq.Expressions\nimport Ng\n$statements\n",
            "App",
            true,
            args
        )
        IlVerifier.Verify(app, additionalReferences: []string{library})
        Assert.Equal(expected, fixture.Run(app))
    }

    private func References(fixture NativeSliceLanguageTests.Fixture, out library string) []string {
        library = fixture.CompileCSharp(Library, "Ng", explicitReferences: true)
        return fixture.ReferencePackArguments(true).Append("/r:" + library).ToArray()
    }
}
