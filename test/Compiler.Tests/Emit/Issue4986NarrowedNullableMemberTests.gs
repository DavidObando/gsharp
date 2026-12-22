// <copyright file="Issue4986NarrowedNullableMemberTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.Tests
import GSharp.Tests
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Text.RegularExpressions
import Xunit

/// Issue #4986: a smart cast narrows `n int32?` to `int32`, which has no
/// `Value`, `HasValue` or `GetValueOrDefault`. `n != nil ? n.Value : 0`
/// compiled in 0.4.1270 and 0.5.7 because the ternary did not narrow; once it
/// did (#4964) the C# idiom stopped compiling, and the if-forms had never
/// accepted it. A member access on a narrowed value-type nullable now binds
/// against the `Nullable<T>` storage when the narrowed type has no member of
/// that name, in every narrowing region. A member the narrowed type does
/// have keeps binding to it.
///
/// Every program goes through the real driver, ilverify and a run, so a
/// read that skipped the `Nullable<T>` storage or the unwrap fails here.
open class Issue4986NarrowedNullableMemberTests {
    /// `int32?` through every narrowing form that narrows a value-type
    /// nullable: `?:` (both guards), the if-expression, the if-statement,
    /// an early return, and a `||` early exit. `&&` does not narrow a
    /// value-type nullable (#4969) and is covered to show it still binds.
    @Fact
    func Int32_Nullable_Members_Bind_In_Every_Narrowing_Form() {
        let result = CompileAndRun(`import System
func ternary(n int32?) int32 -> n != nil ? n.Value : 0
func ternaryElse(n int32?) bool -> n == nil ? false : n.HasValue
func ternaryDefault(n int32?) int32 -> n != nil ? n.GetValueOrDefault() + n.GetValueOrDefault(7) : -1
func ifExpression(n int32?) int32 -> if n != nil { n.Value * 2 } else { -1 }
func ifStatement(n int32?) string {
    if n != nil {
        return "${n.Value} ${n.HasValue} ${n.GetValueOrDefault(9)}"
    }
    return "none"
}
func earlyReturn(n int32?) int32 {
    if n == nil {
        return -1
    }
    return n.Value + n.GetValueOrDefault()
}
func orExit(n int32?, stop bool) int32 {
    if n == nil || stop {
        return -1
    }
    return n.Value + 100
}
func andGuard(n int32?) bool -> n != nil && n.Value > 0
Console.WriteLine("${ternary(3)} ${ternary(nil)} ${ternaryElse(3)} ${ternaryElse(nil)} ${ternaryDefault(4)} ${ternaryDefault(nil)}")
Console.WriteLine("${ifExpression(5)} ${ifExpression(nil)} ${ifStatement(6)} ${ifStatement(nil)}")
Console.WriteLine("${earlyReturn(7)} ${earlyReturn(nil)} ${orExit(1, false)} ${orExit(1, true)} ${andGuard(2)} ${andGuard(nil)}")
`)
        Assert.Equal(
            string.Join(Environment.NewLine, "3 0 True False 8 -1", "10 -1 6 True 6 none", "14 -1 101 -1 True False") +
                Environment.NewLine,
            result.Output
        )
    }

    /// A CLR enum and a CLR struct (`DayOfWeek?`, `TimeSpan?`) take the same
    /// path as `int32?`, including a member chained after `Value`.
    @Fact
    func Clr_Enum_And_Struct_Nullable_Members_Bind_When_Narrowed() {
        let result = CompileAndRun(`import System
func day(d DayOfWeek?) string -> d != nil ? d.Value.ToString() + "/" + d.HasValue.ToString() : "none"
func span(t TimeSpan?) int32 {
    if t != nil {
        return t.Value.Seconds + t.GetValueOrDefault().Minutes
    }
    return -1
}
func spanDefault(t TimeSpan?) int32 -> if t == nil { -1 } else { t.GetValueOrDefault(TimeSpan.Zero).Hours }
Console.WriteLine("${day(DayOfWeek.Monday)} ${day(nil)} ${span(TimeSpan(0, 2, 5))} ${span(nil)} ${spanDefault(TimeSpan(3, 0, 0))}")
`)
        Assert.Equal("Monday/True none 7 -1 3" + Environment.NewLine, result.Output)
    }

    /// A same-compilation struct and enum have no CLR type while binding.
    /// Their `Value` and `HasValue` bind against the open `Nullable<>` and
    /// emit a MemberRef parented at the constructed `Nullable<T>`, narrowed or
    /// not. (Before, `p.Value` on a user `Point?` reported GS0158 even
    /// without a guard.)
    @Fact
    func User_Struct_And_Enum_Nullable_Value_And_HasValue_Bind() {
        let result = CompileAndRun(`import System
struct Point {
    var X int32
    var Y int32
}
enum Color { Red, Green }
func plain(p Point?) int32 -> p.Value.X + (if p.HasValue { 10 } else { 0 })
func plainEnum(c Color?) bool -> c.HasValue
func ternary(p Point?) int32 -> p != nil ? p.Value.X + p.Value.Y : -1
func ternaryEnum(c Color?) bool -> c == nil ? false : c.HasValue
func ifStatement(c Color?) string {
    if c != nil {
        return c.Value.ToString()
    }
    return "none"
}
func earlyReturn(p Point?) int32 {
    if p == nil {
        return -1
    }
    return p.Value.Y
}
Console.WriteLine("${plain(Point{X: 2, Y: 3})} ${plainEnum(Color.Green)} ${plainEnum(nil)}")
Console.WriteLine("${ternary(Point{X: 2, Y: 3})} ${ternary(nil)} ${ternaryEnum(Color.Red)} ${ifStatement(Color.Green)} ${ifStatement(nil)} ${earlyReturn(Point{X: 1, Y: 7})}")
`)
        Assert.Equal(
            string.Join(Environment.NewLine, "12 True False", "5 -1 True Green none 7") + Environment.NewLine,
            result.Output
        )
    }

    /// A `struct`-constrained type parameter's `T?` binds `Value` and
    /// `HasValue` against the open `Nullable<>`, and its getter goes through
    /// the same constructed-`Nullable<T>` MemberRef as a same-compilation
    /// struct's, guarded or not. The if-statement and early-return forms
    /// reported GS0158 before. (`GetValueOrDefault` on `T?` is #5001.)
    @Fact
    func Struct_Constrained_Type_Parameter_Nullable_Members_Bind() {
        let result = CompileAndRun(`import System
func has[T struct](x T?) bool -> x.HasValue
func val[T struct](x T?) T -> x.Value
func ternary[T struct](x T?, fallback T) T -> x != nil ? x.Value : fallback
func statement[T struct](x T?) string {
    if x != nil {
        return "${x.Value}/${x.HasValue}"
    }
    return "none"
}
func early[T struct](x T?) bool {
    if x == nil {
        return false
    }
    return x.HasValue
}
Console.WriteLine("${has[int32](3)} ${has[int32](nil)} ${val[int32](4)} ${ternary[int32](5, -1)} ${ternary[int32](nil, -1)}")
Console.WriteLine("${statement[DayOfWeek](DayOfWeek.Friday)} ${statement[int32](nil)} ${early[int64](7)} ${early[int64](nil)}")
`)
        Assert.Equal(
            string.Join(Environment.NewLine, "True False 4 5 -1", "Friday/True none True False") + Environment.NewLine,
            result.Output
        )
    }

    /// A member the narrowed type declares itself wins: `Box` has its own
    /// `Value`, so `b.Value` in the proven branch is `Box.Value` (an
    /// `int32`), not `Nullable<Box>.Value` (a `Box`).
    @Fact
    func A_Member_Of_The_Narrowed_Type_Keeps_Binding_To_It() {
        let result = CompileAndRun(`import System
struct Box {
    var Value int32
}
func ternary(b Box?) int32 -> b != nil ? b.Value : 0
func ifStatement(b Box?) int32 {
    if b != nil {
        return b.Value + 1
    }
    return 0
}
Console.WriteLine("${ternary(Box{Value: 8})} ${ternary(nil)} ${ifStatement(Box{Value: 4})}")
`)
        Assert.Equal("8 0 5" + Environment.NewLine, result.Output)
    }

    /// A lambda argument executes once when the member uses nullable storage.
    @Fact
    func A_Lambda_Argument_Executes_Once() {
        let result = CompileAndRun(`import System
func run(f () -> int32) int32 {
    calls = calls + 1
    return f()
}
func pick(n int32?) int32 -> n != nil ? n.GetValueOrDefault(run(() -> 40)) : run(() -> 1)
func pickStatement(n int32?) int32 {
    if n != nil {
        return n.GetValueOrDefault(run(() -> 50)) + run(() -> 0)
    }
    return run(() -> 2)
}
var calls = 0
Console.WriteLine("${pick(2)} ${pick(nil)} ${pickStatement(3)} ${pickStatement(nil)} ${calls}")
`)
        Assert.Equal("2 1 3 2 5" + Environment.NewLine, result.Output)
    }

    /// The fallback is decided by looking the name up, not by binding and
    /// watching for a missing-member error. So a member the narrowed type
    /// declares keeps the binding, and its own overload error, even when no
    /// overload applies: `Meter` declares only `GetValueOrDefault(int)`, and
    /// `n.GetValueOrDefault()` must not quietly become
    /// `Nullable<Meter>.GetValueOrDefault()`.
    @Fact
    func An_Inapplicable_Member_Of_The_Narrowed_Type_Is_Not_Replaced() {
        using let fixture = CSharpFixture(
            "namespace Fixture4986 { public struct Meter { public int V; public int GetValueOrDefault(int x) => x + V; } }"
        )
        let rejected = Compile(`import Fixture4986
func pick(n Meter?) Meter -> n != nil ? n.GetValueOrDefault() : Meter()
`, fixture.AssemblyPath)
        Assert.NotEqual(0, rejected.ExitCode)
        Assert.DoesNotContain("GS0113", rejected.Output, StringComparison.Ordinal)
        Assert.True(
            Regex.IsMatch(rejected.Output, `\(2,43,2,62\): error GS0159: [^\n]*GetValueOrDefault`),
            rejected.Output
        )
        let accepted = Compile(`import Fixture4986
func pick(n Meter?) int32 -> n != nil ? n.GetValueOrDefault(3) : 0
`, fixture.AssemblyPath)
        Assert.True(accepted.ExitCode == 0, accepted.Output)
    }

    /// A CLR type's own member wins too (`KeyValuePair.Value` is the pair's
    /// value, not the pair), and an imported extension of the same name that
    /// cannot take the narrowed type (`CollectionExtensions.GetValueOrDefault`
    /// on a dictionary) does not block the fallback.
    @Fact
    func Clr_Members_And_Inapplicable_Extensions_Are_Told_Apart() {
        let result = CompileAndRun(`import System
import System.Collections.Generic
func pairValue(p KeyValuePair[string, int32]?) int32 -> p != nil ? p.Value : -1
func withCollections(n int32?) int32 {
    if n != nil {
        return n.GetValueOrDefault() + n.GetValueOrDefault(defaultValue: 0) + 1
    }
    return 0
}
Console.WriteLine("${pairValue(KeyValuePair[string, int32]("a", 7))} ${pairValue(nil)} ${withCollections(4)} ${withCollections(nil)}")
`)
        Assert.Equal("7 -1 9 0" + Environment.NewLine, result.Output)
    }

    @Fact
    func Named_Tuple_Elements_Keep_Precedence_Over_Nullable_Storage() {
        let result = CompileAndRun(`import System
func direct(t (HasValue bool, X int32)) bool -> t.HasValue
func ternary(t (HasValue bool, X int32)?) bool -> t != nil ? t.HasValue : false
func expression(t (HasValue bool, X int32)?) bool -> if t != nil { t.HasValue } else { false }
func statement(t (HasValue bool, X int32)?) bool {
    if t != nil { return t.HasValue }
    return false
}
Console.WriteLine("${direct((false, 1))} ${ternary((false, 1))} ${expression((false, 1))} ${statement((false, 1))} ${ternary((true, 1))} ${expression((true, 1))} ${statement((true, 1))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`)
        Assert.Equal("False False False False True True True False False False" + Environment.NewLine, result.Output)
    }

    @Fact
    func Imported_Extension_Receiver_Conversions_Keep_The_Narrowed_Binding() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public struct Meter {
        public static implicit operator long(Meter value) => 1;
    }
    public static class Extensions {
        public static int GetValueOrDefault(this long value) => 99;
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func direct(n int32) int32 -> n.GetValueOrDefault()
func narrowed(n int32?) int32 -> n != nil ? n.GetValueOrDefault() : 0
func directMeter(n Meter) int32 -> n.GetValueOrDefault()
func narrowedMeter(n Meter?) int32 -> n != nil ? n.GetValueOrDefault() : 0
Console.WriteLine("${direct(5)} ${narrowed(5)} ${narrowed(nil)} ${directMeter(Meter())} ${narrowedMeter(Meter())} ${narrowedMeter(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("99 99 0 99 99 0" + Environment.NewLine, result.Output)
    }

    @Fact
    func Imported_Generic_Struct_Extension_Receivers_Keep_The_Narrowed_Binding() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public static class Extensions {
        public static int GetValueOrDefault<T>(this System.Collections.Generic.KeyValuePair<T, int> value) => value.Value + 100;
    }
}`)
        let result = CompileAndRun(`import System
import System.Collections.Generic
import Fixture4986
func direct(n KeyValuePair[string, int32]) int32 -> n.GetValueOrDefault()
func narrowed(n KeyValuePair[string, int32]?) int32 -> n != nil ? n.GetValueOrDefault() : -1
let pair = KeyValuePair[string, int32]("a", 7)
Console.WriteLine("${direct(pair)} ${narrowed(pair)} ${narrowed(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("107 107 -1" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("public static int GetValueOrDefault(this System.Enum value) => 99;")
    @InlineData("public static int GetValueOrDefault<T>(this T value) where T : class => 99;")
    func Incompatible_Imported_Extension_Receivers_Do_Not_Block_Storage(method string) {
        using let fixture = CSharpFixture("namespace Fixture4986 { public static class Extensions { " + method + " } }")
        let result = CompileAndRun(`import System
import Fixture4986
func narrowed(n int32?) int32 -> n != nil ? n.GetValueOrDefault() : 0
Console.WriteLine("${narrowed(7)} ${narrowed(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("7 0" + Environment.NewLine, result.Output)
    }

    @Fact
    func Other_Arguments_And_Explicit_Type_Arguments_Can_Widen_Receiver_Bounds() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public static class Extensions {
        public static int GetValueOrDefault<T>(this T value) where T : class => 81;
        public static int GetValueOrDefault<T>(this T value, T other) where T : class => 91;
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func explicitPick(n int32?) int32 -> n != nil ? n.GetValueOrDefault[object]() : 0
func argument(n int32?) int32 -> n != nil ? n.GetValueOrDefault(Object()) : 0
Console.WriteLine("${explicitPick(7)} ${argument(7)} ${explicitPick(nil)} ${argument(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("81 91 0 0" + Environment.NewLine, result.Output)
    }

    @Fact
    func Other_Arguments_Can_Complete_Nullable_Extension_Receiver_Inference() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public static class Extensions {
        public static int GetValueOrDefault<T>(this T? value, T fallback) where T : struct => 99;
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func direct(n int32) int32 -> n.GetValueOrDefault(0)
func narrowed(n int32?) int32 -> n != nil ? n.GetValueOrDefault(0) : 0
func named(n int32?) int32 -> n != nil ? n.GetValueOrDefault(fallback: 0) : 0
func statement(n int32?) int32 {
    if n != nil { return n.GetValueOrDefault(0) }
    return 0
}
Console.WriteLine("${direct(7)} ${narrowed(7)} ${statement(7)} ${named(7)} ${narrowed(nil)} ${statement(nil)} ${named(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("99 99 99 99 0 0 0" + Environment.NewLine, result.Output)
    }

    @Fact
    func Other_Arguments_Can_Complete_Converted_Generic_Extension_Receiver_Inference() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public struct Meter {
        public static implicit operator System.Collections.Generic.KeyValuePair<string, int>(Meter value) => default;
    }
    public static class Extensions {
        public static int GetValueOrDefault<T>(this System.Collections.Generic.KeyValuePair<T, int> value, T fallback) => 99;
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func direct(n Meter) int32 -> n.GetValueOrDefault("")
func narrowed(n Meter?) int32 -> n != nil ? n.GetValueOrDefault("") : 0
func statement(n Meter?) int32 {
    if n != nil { return n.GetValueOrDefault("") }
    return 0
}
Console.WriteLine("${direct(Meter())} ${narrowed(Meter())} ${statement(Meter())} ${narrowed(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("99 99 99 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("System.Collections.Generic.List<T>")
    @InlineData("System.Collections.Generic.IEnumerable<T>")
    @InlineData("T[]")
    func Impossible_Open_Generic_Receivers_Do_Not_Block_Storage(receiver string) {
        using let fixture = CSharpFixture(
            "namespace Fixture4986 { public static class Extensions { public static int GetValueOrDefault<T>(this " +
                receiver +
                " value, T fallback) => 99; } }"
        )
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n int32?) int32 -> n != nil ? n.GetValueOrDefault(0) : 0
func named(n int32?) int32 -> n != nil ? n.GetValueOrDefault(defaultValue: 0) : 0
func expression(n int32?) int32 -> if n != nil { n.GetValueOrDefault(0) } else { 0 }
func statement(n int32?) int32 {
    if n != nil { return n.GetValueOrDefault(0) }
    return 0
}
Console.WriteLine("${ternary(7)} ${expression(7)} ${statement(7)} ${named(7)} ${ternary(nil)} ${expression(nil)} ${statement(nil)} ${named(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("7 7 7 7 0 0 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("U")
    @InlineData("T")
    func Unrepairable_Receiver_Constraints_Do_Not_Block_Storage(fallbackType string) {
        using let fixture = CSharpFixture(
            "namespace Fixture4986 { public static class Extensions { public static int GetValueOrDefault<T,U>(" +
                "this System.Collections.Generic.KeyValuePair<T,U> value, " +
                fallbackType +
                " fallback) where T : class => 99; } }"
        )
        let result = CompileAndRun(`import System
import System.Collections.Generic
import Fixture4986
func ternary(n KeyValuePair[int32, int32]?) int32 -> n != nil ? n.GetValueOrDefault(default(KeyValuePair[int32, int32])).Value : 0
func expression(n KeyValuePair[int32, int32]?) int32 -> if n != nil { n.GetValueOrDefault(default(KeyValuePair[int32, int32])).Value } else { 0 }
func statement(n KeyValuePair[int32, int32]?) int32 {
    if n != nil { return n.GetValueOrDefault(default(KeyValuePair[int32, int32])).Value }
    return 0
}
let pair = KeyValuePair[int32, int32](1, 7)
Console.WriteLine("${ternary(pair)} ${expression(pair)} ${statement(pair)} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("7 7 7 0 0 0" + Environment.NewLine, result.Output)
    }

    @Fact
    func Inferred_Receiver_Conversions_Use_The_Closed_Symbolic_Parameter() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public static class Extensions {
        public static (int, int) GetValueOrDefault<T>(this (long, T) value) => (99, 99);
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func direct(n (int32, int32)) int32 -> n.GetValueOrDefault().Item1
func ternary(n (int32, int32)?) int32 -> n != nil ? n.GetValueOrDefault().Item1 : 0
func expression(n (int32, int32)?) int32 -> if n != nil { n.GetValueOrDefault().Item1 } else { 0 }
func statement(n (int32, int32)?) int32 {
    if n != nil { return n.GetValueOrDefault().Item1 }
    return 0
}
Console.WriteLine("${direct((1, 2))} ${ternary((1, 2))} ${expression((1, 2))} ${statement((1, 2))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("99 99 99 99 0 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("int", "string")
    @InlineData("string", "object")
    func Invariant_Operator_Output_Arguments_Do_Not_Block_Storage(sourceArgument string, targetArgument string) {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public struct Meter {
        public int V;
        public Meter(int value) { V = value; }
        public static implicit operator System.Collections.Generic.KeyValuePair<string, ` + sourceArgument + `>(Meter value) => default;
    }
    public static class Extensions {
        public static int GetValueOrDefault<T>(this System.Collections.Generic.KeyValuePair<T, ` + targetArgument + `> value, T fallback) => 99;
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n Meter?) int32 -> n != nil ? n.GetValueOrDefault(Meter()).V : 0
func expression(n Meter?) int32 -> if n != nil { n.GetValueOrDefault(Meter()).V } else { 0 }
func statement(n Meter?) int32 {
    if n != nil { return n.GetValueOrDefault(Meter()).V }
    return 0
}
Console.WriteLine("${ternary(Meter(7))} ${expression(Meter(7))} ${statement(Meter(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("7 7 7 0 0 0" + Environment.NewLine, result.Output)
    }

    @Fact
    func Other_Arguments_Can_Widen_Interface_Bounds_To_Object() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public struct Probe : System.Collections.Generic.IEnumerable<System.ICloneable> {
        public System.Collections.Generic.IEnumerator<System.ICloneable> GetEnumerator() => throw new System.NotImplementedException();
        System.Collections.IEnumerator System.Collections.IEnumerable.GetEnumerator() => GetEnumerator();
    }
    public static class Extensions {
        public static int GetValueOrDefault<T>(this System.Collections.Generic.IEnumerable<T> value, T fallback) where T : new() => 99;
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func direct(n Probe) int32 -> n.GetValueOrDefault(Object())
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Object()) : 0
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Object()) }
    return 0
}
Console.WriteLine("${direct(Probe())} ${ternary(Probe())} ${statement(Probe())} ${ternary(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("99 99 99 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("Input<U>", "Input[int32]", "Input[int32](7)", "Token(), 0", "T")
    @InlineData(
        "System.Collections.Generic.KeyValuePair<T,int>",
        "KeyValuePair[string,int32]",
        "KeyValuePair[string,int32](\"x\", 7)",
        "\"\", Token()",
        "U"
    )
    func Operator_Input_Independence_Is_Per_Type_Parameter(
        input string,
        receiverType string,
        present string,
        arguments string,
        constrainedParameter string
    ) {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public struct Input<T> { public int V; public Input(int value) { V = value; } }
    public struct Token : System.IDisposable { public void Dispose() {} }
    public struct Box<T,U> {
        public static implicit operator Box<T,U>(` + input + ` value) => default;
    }
    public static class Extensions {
        public static int GetValueOrDefault<T,U>(this Box<T,U> value, T fallback, U other)
            where ` + constrainedParameter + ` : struct, System.IDisposable => 99;
    }
}`)
        let result = CompileAndRun(`import System
import System.Collections.Generic
import Fixture4986
func direct(n RECEIVER) int32 -> n.GetValueOrDefault(ARGUMENTS)
func ternary(n RECEIVER?) int32 -> n != nil ? n.GetValueOrDefault(ARGUMENTS) : 0
func expression(n RECEIVER?) int32 -> if n != nil { n.GetValueOrDefault(ARGUMENTS) } else { 0 }
func statement(n RECEIVER?) int32 {
    if n != nil { return n.GetValueOrDefault(ARGUMENTS) }
    return 0
}
let present = PRESENT
Console.WriteLine("${direct(present)} ${ternary(present)} ${expression(present)} ${statement(present)} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`.Replace("RECEIVER", receiverType).Replace("ARGUMENTS", arguments).Replace("PRESENT", present), fixture.AssemblyPath)
        Assert.Equal("99 99 99 99 0 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("", "0")
    @InlineData("where T : System.IDisposable, new()", "System.IO.MemoryStream()")
    @InlineData("where T : struct, System.IDisposable", "Token()")
    @InlineData("where T : struct, System.Enum", "DayOfWeek.Monday")
    func Other_Arguments_Complete_Target_Declared_Conversion_Bounds(constraint string, fallback string) {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public struct Box<T> {
        public static implicit operator Box<T>(int value) => default;
    }
    public struct Token : System.IDisposable {
        public void Dispose() {}
    }
    public static class Extensions {
        public static int GetValueOrDefault<T>(this Box<T> value, T fallback) ` + constraint + ` => 99;
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func direct(n int32) int32 -> n.GetValueOrDefault(FALLBACK)
func ternary(n int32?) int32 -> n != nil ? n.GetValueOrDefault(FALLBACK) : 0
func expression(n int32?) int32 -> if n != nil { n.GetValueOrDefault(FALLBACK) } else { 0 }
func statement(n int32?) int32 {
    if n != nil { return n.GetValueOrDefault(FALLBACK) }
    return 0
}
Console.WriteLine("${direct(7)} ${ternary(7)} ${expression(7)} ${statement(7)} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`.Replace("FALLBACK", fallback), fixture.AssemblyPath)
        Assert.Equal("99 99 99 99 0 0 0" + Environment.NewLine, result.Output)
    }

    @Fact
    func Free_Operator_Output_Constraints_Substitute_Known_Input_Bounds() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public struct Input<U> {}
    public struct Box<T,U> {
        public static implicit operator Box<T,U>(Input<U> value) => default;
    }
    public static class Extensions {
        public static int GetValueOrDefault<T,U>(this Box<T,U> value, T fallback, U other)
            where T : struct, System.IComparable<U> => 99;
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func direct(n Input[int32]) int32 -> n.GetValueOrDefault(0, 0)
func ternary(n Input[int32]?) int32 -> n != nil ? n.GetValueOrDefault(0, 0) : 0
func expression(n Input[int32]?) int32 -> if n != nil { n.GetValueOrDefault(0, 0) } else { 0 }
func statement(n Input[int32]?) int32 {
    if n != nil { return n.GetValueOrDefault(0, 0) }
    return 0
}
Console.WriteLine("${direct(Input[int32]())} ${ternary(Input[int32]())} ${expression(Input[int32]())} ${statement(Input[int32]())} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("99 99 99 99 0 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("Token", true)
    @InlineData("string", false)
    func Fixed_Operator_Input_Bounds_Preserve_Free_Output_Obligations(element string, applicable bool) {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public interface IBounds<T,U> {}
    public struct Token : System.IDisposable { public void Dispose() {} }
    public struct Input<U> : IBounds<Token,U> { public int V; public Input(int v) { V = v; } }
    public struct Box<T,U> {
        public static implicit operator Box<T,U>(Input<U> value) => default;
    }
    public static class Extensions {
        public static Input<U> GetValueOrDefault<T,U>(this Box<T,U> value, IBounds<T,U> fallback)
            where T : struct, System.IDisposable where U : System.Collections.Generic.IComparer<T> => new Input<U>(99);
    }
}`)
        let direct = if applicable {
            "func direct(n Receiver) int32 -> n.GetValueOrDefault(Receiver()).V\nConsole.WriteLine(direct(Receiver(7)))"
        } else {
            ""
        }
        let result = CompileAndRun((`import System
import System.Collections.Generic
import Fixture4986
func ternary(n Receiver?) int32 -> n != nil ? n.GetValueOrDefault(Receiver()).V : 0
func expression(n Receiver?) int32 -> if n != nil { n.GetValueOrDefault(Receiver()).V } else { 0 }
func statement(n Receiver?) int32 {
    if n != nil { return n.GetValueOrDefault(Receiver()).V }
    return 0
}
DIRECT
Console.WriteLine("${ternary(Receiver(7))} ${expression(Receiver(7))} ${statement(Receiver(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`).Replace("DIRECT", direct).Replace("Receiver", "Input[Comparer[" + element + "]]"), fixture.AssemblyPath)
        Assert.Equal(
            if applicable {
                "99" + Environment.NewLine + "99 99 99 0 0 0" + Environment.NewLine
            } else {
                "7 7 7 0 0 0" + Environment.NewLine
            },
            result.Output
        )
    }

    @Fact
    func Impossible_Free_Output_Constraint_Does_Not_Block_Storage() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public interface IBounds<T,U> {}
    public struct Token : System.IDisposable { public void Dispose() {} }
    public struct Input<U> : IBounds<Token,U> { public int V; public Input(int v) { V = v; } }
    public struct Box<T,U> {
        public static implicit operator Box<T,U>(Input<U> value) => default;
    }
    public static class Extensions {
        public static int GetValueOrDefault<T,U>(this Box<T,U> value, IBounds<T,U> fallback)
            where T : U, System.IDisposable => 99;
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n Input[string]?) int32 -> n != nil ? n.GetValueOrDefault(Input[string]()).V : 0
func expression(n Input[string]?) int32 -> if n != nil { n.GetValueOrDefault(Input[string]()).V } else { 0 }
func statement(n Input[string]?) int32 {
    if n != nil { return n.GetValueOrDefault(Input[string]()).V }
    return 0
}
Console.WriteLine("${ternary(Input[string](7))} ${expression(Input[string](7))} ${statement(Input[string](7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("7 7 7 0 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData(
        "in T,in U",
        "object,object",
        "System.IO.MemoryStream,System.IO.MemoryStream",
        "where T : U where U : System.IDisposable"
    )
    @InlineData(
        "in T,in U",
        "System.Collections.Generic.List<string>,object",
        "System.Collections.Generic.List<string>,string",
        "where T : System.Collections.Generic.List<U>"
    )
    @InlineData(
        "T,in U",
        "System.Collections.Generic.List<string>,object",
        "System.Collections.Generic.List<string>,string",
        "where T : System.Collections.Generic.List<U>"
    )
    @InlineData(
        "in T,in U",
        "object,object",
        "System.Collections.Generic.List<string>,string",
        "where T : System.Collections.Generic.List<U>"
    )
    @InlineData(
        "in T,in U",
        "System.Collections.Generic.List<string>,object",
        "DerivedList<string>,string",
        "where T : DerivedList<U>"
    )
    @InlineData(
        "in T,in U",
        "System.Collections.Generic.List<System.Collections.Generic.List<string>>,object",
        "System.Collections.Generic.List<System.Collections.Generic.List<string>>,string",
        "where T : System.Collections.Generic.List<System.Collections.Generic.List<U>>"
    )
    @InlineData(
        "in T,in U",
        "System.Collections.Generic.List<string[]>,object",
        "System.Collections.Generic.List<string[]>,string",
        "where T : System.Collections.Generic.List<U[]>"
    )
    @InlineData(
        "in T,in U",
        "System.IO.Stream,object",
        "System.IO.MemoryStream,System.IO.MemoryStream",
        "where T : U where U : System.IO.Stream"
    )
    func Dependent_Receiver_Bounds_Can_Refine_Together(
        variance string,
        receiverArguments string,
        fallbackArguments string,
        constraints string
    ) {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public class DerivedList<T> : System.Collections.Generic.List<T> {}
    public interface IProbe<` + variance + `> {}
    public interface IBounds<in T,in U> {}
    public struct Probe : IProbe<` + receiverArguments + `>, IBounds<` + fallbackArguments + `> {
        public int V; public Probe(int v) { V = v; }
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<T,U>(this IProbe<T,U> value, IBounds<T,U> fallback)
            ` + constraints + ` => new Probe(99);
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func direct(n Probe) int32 -> n.GetValueOrDefault(Probe()).V
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Probe()).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Probe()).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Probe()).V }
    return 0
}
Console.WriteLine("${direct(Probe(7))} ${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("99 99 99 99 0 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("System.Exception,object", "where T : System.Collections.Generic.List<U>")
    @InlineData(
        "System.Collections.Generic.List<string>,System.IO.Stream",
        "where T : System.Collections.Generic.List<U>"
    )
    @InlineData("DerivedList<string>,System.IO.Stream", "where T : System.Collections.Generic.List<U>")
    @InlineData(
        "System.Collections.Generic.List<System.Exception>,object",
        "where T : System.Collections.Generic.List<System.Collections.Generic.List<U>>"
    )
    @InlineData(
        "System.Collections.Generic.List<System.Exception>,object",
        "where T : System.Collections.Generic.List<U[]>"
    )
    @InlineData("System.Exception,object", "where T : U where U : System.IO.Stream")
    @InlineData("System.Exception,object", "where T : U where U : System.Collections.Generic.List<string>")
    @InlineData("System.Action<string>,System.IDisposable", "where T : U")
    @InlineData("System.Action<string>,object", "where T : U where U : System.IDisposable")
    @InlineData("System.Action<string>,object", "where T : System.Collections.Generic.IComparer<U>")
    @InlineData("System.Func<System.IO.Stream>,System.Func<System.Exception>", "where T : U")
    @InlineData("System.Action<int>,System.Action<long>", "where T : U")
    @InlineData("System.Action<string>,System.Func<object>", "where T : U")
    @InlineData("System.Func<object[]>,System.Func<System.IDisposable>", "where T : U")
    @InlineData("System.Func<int[]>,System.Func<System.Collections.Generic.IList<string>>", "where T : U")
    func Impossible_Joint_Receiver_Bounds_Preserve_Nullable_Storage(receiverArguments string, constraints string) {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public class DerivedList<T> : System.Collections.Generic.List<T> {}
    public interface IProbe<in T,in U> {}
    public interface IBounds<in T,in U> {}
    public struct Probe : IProbe<` + receiverArguments + `>, IBounds<object,object> {
        public int V; public Probe(int v) { V = v; }
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<T,U>(this IProbe<T,U> value, IBounds<T,U> fallback)
            ` + constraints + ` => new Probe(99);
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Probe()).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Probe()).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Probe()).V }
    return 0
}
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("7 7 7 0 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData(
        "System.Collections.Generic.IList<string>",
        "System.IO.Stream",
        "System.Collections.Generic.IList<U>",
        false
    )
    @InlineData("System.Collections.Generic.IList<string>", "string", "System.Collections.Generic.IList<U>", true)
    @InlineData(
        "System.Collections.Generic.IEnumerable<string>",
        "System.IO.Stream",
        "System.Collections.Generic.IEnumerable<U>",
        false
    )
    @InlineData(
        "System.Collections.Generic.IComparer<System.IO.Stream>",
        "System.Exception",
        "System.Collections.Generic.IComparer<U>",
        false
    )
    @InlineData(
        "System.Collections.Generic.IComparer<object>",
        "System.IO.Stream",
        "System.Collections.Generic.IComparer<U>",
        true
    )
    @InlineData("Multiple", "System.IO.Stream", "IView<U>", false)
    @InlineData("MultipleCompatible", "System.IO.Stream", "IView<U>", true)
    func Open_Interface_Constraints_Preserve_Lower_Bound_Obligations(
        lower string,
        upper string,
        constraint string,
        compatible bool
    ) {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public interface IView<T> {}
    public class Multiple : IView<string>, IView<System.Exception> {}
    public class MultipleCompatible : IView<System.IO.Stream>, IView<System.IO.MemoryStream> {}
    public interface IProbe<out T,in U> {}
    public interface IBounds<in T,in U> {}
    public struct Probe : IProbe<` + lower + `,` + upper + `>, IBounds<object,object> {
        public int V; public Probe(int v) { V = v; }
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<T,U>(this IProbe<T,U> value, IBounds<T,U> fallback)
            where T : ` + constraint + ` => new Probe(99);
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Probe()).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Probe()).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Probe()).V }
    return 0
}
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        let expected = if compatible {
            "99 99 99 0 0 0"
        } else {
            "7 7 7 0 0 0"
        }
        Assert.Equal(expected + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func Open_Interface_Alternatives_Keep_Dependent_Obligations(compatible bool) {
        let alternatives = if compatible {
            "IView<System.IO.Stream>, IView<System.IO.MemoryStream>"
        } else {
            "IView<string>, IView<System.Exception>"
        }
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public interface IView<T> {}
    public class First : ` + alternatives + ` {}
    public class Second : ` + alternatives + ` {}
    public class Outer : IView<First>, IView<Second> {}
    public interface IProbe<out T,in U,in V> {}
    public interface IBounds<in T,in U,in V> {}
    public struct Probe : IProbe<Outer,object,System.IO.Stream>, IBounds<object,object,object> {
        public int V; public Probe(int v) { V = v; }
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<T,U,V>(this IProbe<T,U,V> value, IBounds<T,U,V> fallback)
            where T : IView<U> where U : IView<V> => new Probe(99);
    }
}`)
        let source = `import System
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Probe()).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Probe()).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Probe()).V }
    return 0
}
`
        if compatible {
            // Ordinary inference still rejects this valid candidate (#5021).
            // The name probe must retain it and preserve those diagnostics.
            let direct = Compile(`import Fixture4986
func direct(n Probe) int32 -> n.GetValueOrDefault(Probe()).V
`, fixture.AssemblyPath)
            let guarded = Compile(source, fixture.AssemblyPath)
            Assert.NotEqual(0, direct.ExitCode)
            Assert.Equal(1, Regex.Matches(direct.Output, "error GS0159:").Count)
            Assert.NotEqual(0, guarded.ExitCode)
            Assert.Equal(3, Regex.Matches(guarded.Output, "error GS0159:").Count)
            return
        }
        let result = CompileAndRun(source + `
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath, compileInSeparateProcess: true)
        Assert.Equal("7 7 7 0 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("object", "System.IO.Stream", false)
    @InlineData("IView<string>", "string", true)
    func Fixed_Boxed_Lower_Bounds_Preserve_Interface_Obligations(
        receiverBound string,
        argumentBound string,
        compatible bool
    ) {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public interface IView<T> {}
    public struct Token : IView<string> {}
    public interface IProbe<in T,in U,V> {}
    public interface IBounds<in T,in U> {}
    public struct Probe : IProbe<` + receiverBound + `,` + argumentBound + `,Token>, IBounds<object,object> {
        public int V; public Probe(int v) { V = v; }
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<T,U,V>(this IProbe<T,U,V> value, IBounds<T,U> fallback)
            where T : IView<U> where V : T => new Probe(99);
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Probe()).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Probe()).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Probe()).V }
    return 0
}
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        let expected = if compatible {
            "99 99 99 0 0 0"
        } else {
            "7 7 7 0 0 0"
        }
        Assert.Equal(expected + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("int32", "7", "GetValueOrDefault() {}", "", 7)
    @InlineData("Probe", "Probe(7)", "GetValueOrDefault(0) {}", ".V", 99)
    @InlineData("Bag", "Bag(7)", "GetValueOrDefault() { 1 }", ".V", 8)
    func Initializer_Suffixes_Preserve_Nullable_And_Underlying_Member_Precedence(
        type string,
        value string,
        call string,
        member string,
        expected int32
    ) {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public struct Probe {
        public int V; public Probe(int v) { V = v; }
        public Probe GetValueOrDefault(int fallback) => new Probe(99);
    }
    public struct Bag {
        public int V; public Bag(int v) { V = v; }
        public void Add(int value) { V += value; }
    }
}`)
        let invocation = "n." + call + member
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n ` + type + `?) int32 -> n != nil ? ` + invocation + ` : 0
func expression(n ` + type + `?) int32 -> if n != nil { ` + invocation + ` } else { 0 }
func statement(n ` + type + `?) int32 {
    if n != nil { return ` + invocation + ` }
    return 0
}
Console.WriteLine("${ternary(` + value + `)} ${expression(` + value + `)} ${statement(` + value + `)} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("${expected} ${expected} ${expected} 0 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("string", "object,object", false)
    @InlineData("System.IO.MemoryStream", "Token,System.IO.MemoryStream", true)
    func Receiver_Struct_Bounds_Preserve_Identity_And_Boxing_Obligations(
        element string,
        fallbackArguments string,
        compatible bool
    ) {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public interface IView<T> {}
    public interface IBounds<in T,in U> {}
    public struct Token : IView<` + element + `>, IBounds<` + fallbackArguments + `> {
        public int V; public Token(int v) { V = v; }
    }
    public static class Extensions {
        public static Token GetValueOrDefault<T,U>(this T value, IBounds<T,U> fallback)
            where T : IView<U> where U : System.IO.Stream => new Token(99);
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n Token?) int32 -> n != nil ? n.GetValueOrDefault(Token()).V : 0
func expression(n Token?) int32 -> if n != nil { n.GetValueOrDefault(Token()).V } else { 0 }
func statement(n Token?) int32 {
    if n != nil { return n.GetValueOrDefault(Token()).V }
    return 0
}
Console.WriteLine("${ternary(Token(7))} ${expression(Token(7))} ${statement(Token(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        let expected = if compatible {
            "99 99 99 0 0 0"
        } else {
            "7 7 7 0 0 0"
        }
        Assert.Equal(expected + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    func Numeric_Promotion_Alternatives_Keep_Dependent_Constraints(requiresValue bool, compatible bool) {
        let constraint = if compatible {
            "struct, System.IComparable<long>"
        } else {
            "System.IO.Stream"
        }
        let fallback = if compatible {
            "int64(0), int64(0)"
        } else {
            "0"
        }
        let parameters = if compatible {
            "T fallback, U bound"
        } else {
            "IBounds<T,U> fallback"
        }
        let receiverConstraint = if requiresValue {
            "struct, "
        } else {
            ""
        }
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public interface IBounds<in T,in U> {}
    public static class Extensions {
        public static int GetValueOrDefault<T,U>(this T value, ` + parameters + `)
            where T : ` + receiverConstraint + `System.IComparable<U> where U : ` + constraint + ` =>
                typeof(T) == typeof(long) && typeof(U) == typeof(long) ? 99 : 98;
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n int32?) int32 -> n != nil ? n.GetValueOrDefault(` + fallback + `) : 0
func expression(n int32?) int32 -> if n != nil { n.GetValueOrDefault(` + fallback + `) } else { 0 }
func statement(n int32?) int32 {
    if n != nil { return n.GetValueOrDefault(` + fallback + `) }
    return 0
}
Console.WriteLine("${ternary(7)} ${expression(7)} ${statement(7)} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        let expected = if compatible {
            "99 99 99 0 0 0"
        } else {
            "7 7 7 0 0 0"
        }
        Assert.Equal(expected + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func Numeric_Receiver_Preserves_Boxing_Alternatives(requiresReference bool) {
        let receiverConstraint = if requiresReference {
            "class, "
        } else {
            ""
        }
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public static class Extensions {
        public static int GetValueOrDefault<T,U>(this T value, T fallback, U bound)
            where T : ` + receiverConstraint + `System.IComparable<U> where U : struct =>
                typeof(T) == typeof(System.IComparable<int>) && typeof(U) == typeof(int) ? 99 : 98;
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n int32?, fallback IComparable[int32]) int32 -> n != nil ? n.GetValueOrDefault(fallback, 0) : 0
func expression(n int32?, fallback IComparable[int32]) int32 -> if n != nil { n.GetValueOrDefault(fallback, 0) } else { 0 }
func statement(n int32?, fallback IComparable[int32]) int32 {
    if n != nil { return n.GetValueOrDefault(fallback, 0) }
    return 0
}
let fallback IComparable[int32] = 0
Console.WriteLine("${ternary(7, fallback)} ${expression(7, fallback)} ${statement(7, fallback)} ${ternary(nil, fallback)} ${expression(nil, fallback)} ${statement(nil, fallback)}")
`, fixture.AssemblyPath)
        Assert.Equal("99 99 99 0 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData(false, false, false)
    @InlineData(false, true, false)
    @InlineData(true, false, false)
    @InlineData(true, true, false)
    @InlineData(true, true, true)
    func Fixed_Numeric_Bounds_Preserve_Boxing_Constraints(
        requiresReference bool,
        slotMentionsReceiver bool,
        invariantReceiver bool
    ) {
        let receiverConstraint = if requiresReference {
            "class, "
        } else {
            ""
        }
        let parameters = if slotMentionsReceiver {
            "IBounds<T,U,V> fallback"
        } else {
            "T fallback, U bound"
        }
        let fallbackType = if slotMentionsReceiver {
            "Bounds"
        } else {
            "IComparable[int32]"
        }
        let fallbackValue = if slotMentionsReceiver {
            "Bounds()"
        } else {
            "0"
        }
        let invocation = if slotMentionsReceiver {
            "fallback"
        } else {
            "fallback, 0"
        }
        let receiverType = if invariantReceiver {
            "IProbe<V>"
        } else {
            "V"
        }
        let type = if invariantReceiver {
            "Probe"
        } else {
            "int32"
        }
        let value = if invariantReceiver {
            "Probe()"
        } else {
            "7"
        }
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public interface IProbe<V> {}
    public struct Probe : IProbe<int> {}
    public interface IBounds<T,U,V> {}
    public sealed class Bounds : IBounds<System.IComparable<int>,int,int> {}
    public static class Extensions {
        public static int GetValueOrDefault<T,U,V>(this ` + receiverType + ` value, ` + parameters + `)
            where V : struct, T where T : ` + receiverConstraint + `System.IComparable<U> where U : struct =>
                typeof(V) == typeof(int) && typeof(T) == typeof(System.IComparable<int>) && typeof(U) == typeof(int) ? 99 : 98;
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func direct(n ` + type + `, fallback ` + fallbackType + `) int32 -> n.GetValueOrDefault(` + invocation + `)
func ternary(n ` + type + `?, fallback ` + fallbackType + `) int32 -> n != nil ? n.GetValueOrDefault(` + invocation + `) : 0
func expression(n ` + type + `?, fallback ` + fallbackType + `) int32 -> if n != nil { n.GetValueOrDefault(` + invocation + `) } else { 0 }
func statement(n ` + type + `?, fallback ` + fallbackType + `) int32 {
    if n != nil { return n.GetValueOrDefault(` + invocation + `) }
    return 0
}
let fallback ` + fallbackType + ` = ` + fallbackValue + `
Console.WriteLine("${direct(` + value + `, fallback)} ${ternary(` + value + `, fallback)} ${expression(` + value + `, fallback)} ${statement(` + value + `, fallback)} ${ternary(nil, fallback)} ${expression(nil, fallback)} ${statement(nil, fallback)}")
`, fixture.AssemblyPath)
        Assert.Equal("99 99 99 99 0 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("IDisposable", false)
    @InlineData("IComparable<U>", false)
    @InlineData("IComparable<(long,long)>", true)
    func Tuple_Promotions_Preserve_Constructor_And_Interface_Obligations(constraint string, compatible bool) {
        let dependent = constraint == "IComparable<U>"
        let typeParameters = if dependent {
            "T,U"
        } else {
            "T"
        }
        let parameters = if dependent {
            "IBounds<T,U> fallback"
        } else {
            "T fallback"
        }
        let constraints = if dependent {
            "where T : struct, IComparable<U> where U : System.IO.Stream"
        } else {
            "where T : " +
                (
                    if compatible {
                        "struct, "
                    } else {
                        ""
                    }
                ) +
                constraint
        }
        let fallback = if compatible {
            "(int64(0), int64(0))"
        } else {
            "(0,0)"
        }
        let body = if compatible {
            "typeof(T) == typeof((long,long)) ? (99,0) : (98,0)"
        } else {
            "(99,0)"
        }
        using let fixture = CSharpFixture(`using System;
namespace Fixture4986 {
    public interface IBounds<T,U> {}
    public static class Extensions {
        public static (int,int) GetValueOrDefault<` + typeParameters + `>(this T value, ` + parameters + `)
            ` + constraints + ` => ` + body + `;
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n (int32,int32)?) int32 -> n != nil ? n.GetValueOrDefault(` + fallback + `).Item1 : 0
func expression(n (int32,int32)?) int32 -> if n != nil { n.GetValueOrDefault(` + fallback + `).Item1 } else { 0 }
func statement(n (int32,int32)?) int32 {
    if n != nil { return n.GetValueOrDefault(` + fallback + `).Item1 }
    return 0
}
Console.WriteLine("${ternary((7,8))} ${expression((7,8))} ${statement((7,8))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        let expected = if compatible {
            "99 99 99 0 0 0"
        } else {
            "7 7 7 0 0 0"
        }
        Assert.Equal(expected + Environment.NewLine, result.Output)
    }

    @Fact
    func Partially_Open_Tuple_Constraints_Preserve_Fixed_And_Inferred_Slots() {
        using let fixture = CSharpFixture(`using System;
namespace Fixture4986 {
    public static class Extensions {
        public static (int,int) GetValueOrDefault<T,U>(this T value, T fallback, U other)
            where T : struct, IComparable<(U,long)> =>
                typeof(T) == typeof((long,long)) && typeof(U) == typeof(long) ? (99,0) : (98,0);
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func direct(n (int32,int32)) int32 -> n.GetValueOrDefault((int64(0),int64(0)), int64(0)).Item1
func ternary(n (int32,int32)?) int32 -> n != nil ? n.GetValueOrDefault((int64(0),int64(0)), int64(0)).Item1 : 0
func expression(n (int32,int32)?) int32 -> if n != nil { n.GetValueOrDefault((int64(0),int64(0)), int64(0)).Item1 } else { 0 }
func statement(n (int32,int32)?) int32 {
    if n != nil { return n.GetValueOrDefault((int64(0),int64(0)), int64(0)).Item1 }
    return 0
}
Console.WriteLine("${direct((7,8))} ${ternary((7,8))} ${expression((7,8))} ${statement((7,8))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("99 99 99 99 0 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("closed-ref")
    @InlineData("generic-ref")
    @InlineData("readonly-in")
    func Extension_Receiver_Ref_Kinds_Preserve_Identity(kind string) {
        let declaration = if kind == "generic-ref" {
            "public static int GetValueOrDefault<T>(this ref T value, T fallback) where T : struct, IComparable<long> => 99;"
        } else if kind == "readonly-in" {
            "public static int GetValueOrDefault(this in int value) => 99;"
        } else {
            "public static int GetValueOrDefault(this ref long value) => 99;"
        }
        let argument = if kind == "generic-ref" {
            "0"
        } else {
            ""
        }
        using let fixture = CSharpFixture(`using System;
namespace Fixture4986 { public static class Extensions { ` + declaration + ` } }`)
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n int32?) int32 -> n != nil ? n.GetValueOrDefault(` + argument + `) : 0
func expression(n int32?) int32 -> if n != nil { n.GetValueOrDefault(` + argument + `) } else { 0 }
func statement(n int32?) int32 {
    if n != nil { return n.GetValueOrDefault(` + argument + `) }
    return 0
}
Console.WriteLine("${ternary(7)} ${expression(7)} ${statement(7)} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        let expected = if kind == "readonly-in" {
            "99 99 99 0 0 0"
        } else {
            "7 7 7 0 0 0"
        }
        Assert.Equal(expected + Environment.NewLine, result.Output)
    }

    @Fact
    func Tuple_Receiver_Array_Elements_Remain_Invariant() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public static class Extensions {
        public static (string[],int) GetValueOrDefault<T>(this (T[],int) value, T fallback)
            where T : new() => (System.Array.Empty<string>(),99);
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n ([]string,int32)?) int32 -> n != nil ? n.GetValueOrDefault(([]string{"x"},0)).Item2 : 0
func expression(n ([]string,int32)?) int32 -> if n != nil { n.GetValueOrDefault(([]string{"x"},0)).Item2 } else { 0 }
func statement(n ([]string,int32)?) int32 {
    if n != nil { return n.GetValueOrDefault(([]string{"x"},0)).Item2 }
    return 0
}
Console.WriteLine("${ternary(([]string{"x"},7))} ${expression(([]string{"x"},7))} ${statement(([]string{"x"},7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("7 7 7 0 0 0" + Environment.NewLine, result.Output)
    }

    @Fact
    func Rectangular_Array_And_Interface_Receiver_Variance_Remains_Available() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public interface IProbe<out T> {}
    public struct Probe : IProbe<string[,]> {
        public int V; public Probe(int value) { V = value; }
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<T>(this IProbe<T[,]> value, T fallback)
            where T : new() => new Probe(99);
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func direct(n Probe) int32 -> n.GetValueOrDefault(Object()).V
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Object()).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Object()).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Object()).V }
    return 0
}
Console.WriteLine("${direct(Probe(7))} ${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("99 99 99 99 0 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    func Nullable_Tuple_Lower_Bounds_Respect_Nonnullable_Value_Constraints(requiresValue bool) {
        let constraint = if requiresValue {
            "struct"
        } else {
            "new()"
        }
        let fallback = if requiresValue {
            "default((int32?,int32))"
        } else {
            "default(int32?)"
        }
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public static class Extensions {
        public static (int,int) GetValueOrDefault<T>(this (T,int) value, T fallback)
            where T : ` + constraint + ` => (0,99);
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n (int32?,int32)?) int32 -> n != nil ? n.GetValueOrDefault(` + fallback + `).Item2 : 0
func expression(n (int32?,int32)?) int32 -> if n != nil { n.GetValueOrDefault(` + fallback + `).Item2 } else { 0 }
func statement(n (int32?,int32)?) int32 {
    if n != nil { return n.GetValueOrDefault(` + fallback + `).Item2 }
    return 0
}
Console.WriteLine("${ternary((default(int32?),7))} ${expression((default(int32?),7))} ${statement((default(int32?),7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        let expected = if requiresValue {
            "7 7 7 0 0 0"
        } else {
            "99 99 99 0 0 0"
        }
        Assert.Equal(expected + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("Guid", "Guid.Empty")
    @InlineData("DateTime", "DateTime.MinValue")
    func Declared_Value_Constraints_Are_Not_Receiver_Variance_Bounds(type string, value string) {
        using let fixture = CSharpFixture(`using System;
namespace Fixture4986 {
    public static class Extensions {
        public static (int,int) GetValueOrDefault<T,U>(this T value, T fallback, U other)
            where T : struct, IComparable<(U,int)> where U : struct =>
                typeof(T) == typeof((` + type + `,int)) && typeof(U) == typeof(` + type + `) ? (99,0) : (98,0);
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func direct(n (` + type + `,int32)) int32 -> n.GetValueOrDefault((` + value + `,0), ` + value + `).Item1
func ternary(n (` + type + `,int32)?) int32 -> n != nil ? n.GetValueOrDefault((` + value + `,0), ` + value + `).Item1 : 0
func expression(n (` + type + `,int32)?) int32 -> if n != nil { n.GetValueOrDefault((` + value + `,0), ` + value + `).Item1 } else { 0 }
func statement(n (` + type + `,int32)?) int32 {
    if n != nil { return n.GetValueOrDefault((` + value + `,0), ` + value + `).Item1 }
    return 0
}
Console.WriteLine("${direct((` + value + `,7))} ${ternary((` + value + `,7))} ${expression((` + value + `,7))} ${statement((` + value + `,7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("99 99 99 99 0 0 0" + Environment.NewLine, result.Output)
    }

    @Fact
    func Tuple_Slot_Aliases_Retain_Method_Parameter_Constraints() {
        using let fixture = CSharpFixture(`using System;
namespace Fixture4986 {
    public interface IBounds<T,U,V> {}
    public static class Extensions {
        public static (int,int) GetValueOrDefault<T,U,V>(this T value, IBounds<T,U,V> fallback)
            where T : struct, IComparable<(U,V)> where U : System.IO.Stream => (99,0);
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n (int32,int32)?) int32 -> n != nil ? n.GetValueOrDefault((0,0)).Item1 : 0
func expression(n (int32,int32)?) int32 -> if n != nil { n.GetValueOrDefault((0,0)).Item1 } else { 0 }
func statement(n (int32,int32)?) int32 {
    if n != nil { return n.GetValueOrDefault((0,0)).Item1 }
    return 0
}
Console.WriteLine("${ternary((7,8))} ${expression((7,8))} ${statement((7,8))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("7 7 7 0 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func Recovered_Tuple_Constructors_Retain_Fixed_Lower_Bounds(compatible bool) {
        let type = if compatible {
            "((int32,int32),(int32,int32))"
        } else {
            "((int32,int32),string)"
        }
        let value = if compatible {
            "((7,8),(0,0))"
        } else {
            `((7,8),"")`
        }
        let fallback = if compatible {
            "Bounds()"
        } else {
            `((0,0),"")`
        }
        using let fixture = CSharpFixture(`using System;
namespace Fixture4986 {
    public interface IBounds<T,U> {}
    public sealed class Bounds : IBounds<(int,int),(int,int)> {}
    public static class Extensions {
        public static ((int,int),V) GetValueOrDefault<T,U,V>(this (T,V) value, IBounds<T,U> fallback)
            where T : struct, IComparable<U> where V : U => ((99,0), value.Item2);
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n ` + type + `?) int32 -> n != nil ? n.GetValueOrDefault(` + fallback + `).Item1.Item1 : 0
func expression(n ` + type + `?) int32 -> if n != nil { n.GetValueOrDefault(` + fallback + `).Item1.Item1 } else { 0 }
func statement(n ` + type + `?) int32 {
    if n != nil { return n.GetValueOrDefault(` + fallback + `).Item1.Item1 }
    return 0
}
Console.WriteLine("${ternary(` + value + `)} ${expression(` + value + `)} ${statement(` + value + `)} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        let expected = if compatible {
            "99 99 99 0 0 0"
        } else {
            "7 7 7 0 0 0"
        }
        Assert.Equal(expected + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("System.Exception", "string", "where T : System.Collections.Generic.List<U>")
    @InlineData("object", "string", "where T : System.IDisposable where U : T")
    @InlineData("object", "int", "where T : U")
    @InlineData(
        "object",
        "System.Collections.Generic.Comparer<string>",
        "where T : System.IDisposable where U : System.Collections.Generic.IComparer<T>"
    )
    func Dependent_Constraints_Preserve_Fixed_Argument_Obligations(
        bound string,
        fixedArgument string,
        constraints string
    ) {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public interface IProbe<in T, U> {}
    public struct Probe : IProbe<` + bound + `, ` + fixedArgument + `> {
        public int V;
        public Probe(int value) { V = value; }
    }
    public static class Extensions {
        public static int GetValueOrDefault<T,U>(this IProbe<T,U> value,
            System.Collections.Generic.IComparer<T> fallback) ` + constraints + ` => 99;
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Probe()).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Probe()).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Probe()).V }
    return 0
}
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("7 7 7 0 0 0" + Environment.NewLine, result.Output)
    }

    @Fact
    func Dependent_Contravariant_Constraints_Can_Refine_Unknown_Bounds() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public interface IProbe<in T, U> {}
    public struct Probe : IProbe<object, System.Collections.Generic.Comparer<System.IO.MemoryStream>> {}
    public static class Extensions {
        public static int GetValueOrDefault<T,U>(this IProbe<T,U> value,
            System.Collections.Generic.IComparer<T> fallback) where T : System.IDisposable, new()
            where U : System.Collections.Generic.IComparer<T> => 99;
    }
}`)
        let result = CompileAndRun(`import System
import System.IO
import System.Collections.Generic
import Fixture4986
func direct(n Probe) int32 -> n.GetValueOrDefault(Comparer[MemoryStream].Default)
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Comparer[MemoryStream].Default) : 0
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Comparer[MemoryStream].Default) }
    return 0
}
Console.WriteLine("${direct(Probe())} ${ternary(Probe())} ${statement(Probe())} ${ternary(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("99 99 99 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("string", "System.IDisposable")
    @InlineData("System.IO.Stream", "System.Exception")
    func Impossible_Contravariant_Subtypes_Do_Not_Block_Storage(bound string, constraint string) {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public struct Probe : System.Collections.Generic.IComparer<` + bound + `> {
        public int V;
        public Probe(int value) { V = value; }
        public int Compare(` + bound + ` left, ` + bound + ` right) => 0;
    }
    public static class Extensions {
        public static int GetValueOrDefault<T>(this System.Collections.Generic.IComparer<T> value,
            System.Collections.Generic.IComparer<T> fallback) where T : ` + constraint + ` => 99;
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Probe()).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Probe()).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Probe()).V }
    return 0
}
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("7 7 7 0 0 0" + Environment.NewLine, result.Output)
    }

    @Fact
    func Possible_Subtypes_Do_Not_Mask_Other_Unrepairable_Constraints() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public interface IProbe<in T, U> {}
    public struct Probe : IProbe<object, int> {
        public int V;
        public Probe(int value) { V = value; }
    }
    public static class Extensions {
        public static int GetValueOrDefault<T,U>(this IProbe<T,U> value,
            System.Collections.Generic.IComparer<T> fallback) where T : System.IDisposable where U : class => 99;
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Probe()).V : 0
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Probe()).V }
    return 0
}
Console.WriteLine("${ternary(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("7 7 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("")
    @InlineData(", new()")
    func Other_Arguments_Refine_Contravariant_Receiver_Bounds(additionalConstraint string) {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public struct Probe : System.Collections.Generic.IComparer<object> {
        public int Compare(object left, object right) => 0;
    }
    public static class Extensions {
        public static int GetValueOrDefault<T>(this System.Collections.Generic.IComparer<T> value,
            System.Collections.Generic.IComparer<T> fallback) where T : System.IDisposable` + additionalConstraint + ` => 99;
    }
}`)
        let result = CompileAndRun(`import System
import System.IO
import System.Collections.Generic
import Fixture4986
func direct(n Probe) int32 -> n.GetValueOrDefault(Comparer[MemoryStream].Default)
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Comparer[MemoryStream].Default) : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Comparer[MemoryStream].Default) } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Comparer[MemoryStream].Default) }
    return 0
}
Console.WriteLine("${direct(Probe())} ${ternary(Probe())} ${expression(Probe())} ${statement(Probe())} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("99 99 99 99 0 0 0" + Environment.NewLine, result.Output)
    }

    /// A second argument bind hoisted another `out var`, reporting GS0102.
    @Fact
    func Arguments_Are_Bound_Once() {
        let result = CompileAndRun(`import System
func fallback(out x int32) int32 {
    x = 5
    return x
}
func declared(n int32?, o object) int32 -> n != nil ? n.GetValueOrDefault((o is string s) ? fallback(out var x) + s.Length : 0) : 0
Console.WriteLine("${declared(3, "z")} ${declared(nil, "z")}")
`)
        Assert.Equal("3 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    func Open_Nonreceiver_Parameters_Retain_Dependent_Constraints(constructed bool, applicable bool) {
        let receiver = if constructed {
            "System.Collections.Generic.KeyValuePair<T,int>"
        } else {
            "T"
        }
        let constraints = if constructed {
            "where T : U where U : System.IO.Stream"
        } else {
            "where U : T, System.IDisposable"
        }
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public struct Token : System.IDisposable {
        public int V; public Token(int v) { V = v; } public void Dispose() {}
    }
    public static class Extensions {
        public static ` + receiver + ` GetValueOrDefault<T,U>(this ` + receiver + ` value, U fallback)
            ` + constraints + ` => default;
    }
}`)
        let type = if constructed {
            if applicable {
                "KeyValuePair[System.IO.MemoryStream,int32]"
            } else {
                "KeyValuePair[string,int32]"
            }
        } else {
            if applicable {
                "Token"
            } else {
                "int32"
            }
        }
        let present = if constructed {
            type +
                "(" +
                (
                    if applicable {
                        "System.IO.MemoryStream()"
                    } else {
                        "\"\""
                    }
                ) +
                ", 7)"
        } else {
            if applicable {
                "Token(7)"
            } else {
                "7"
            }
        }
        let fallback = if constructed {
            if applicable {
                "System.IO.MemoryStream()"
            } else {
                "default(" + type + ")"
            }
        } else {
            if applicable {
                "Token()"
            } else {
                "0"
            }
        }
        let read = if constructed {
            ".Value"
        } else {
            if applicable {
                ".V"
            } else {
                ""
            }
        }
        let direct = if applicable {
            "func direct(n RECEIVER) int32 -> n.GetValueOrDefault(FALLBACK)READ\nConsole.WriteLine(direct(PRESENT))"
        } else {
            ""
        }
        let result = CompileAndRun((`import System
import System.Collections.Generic
import Fixture4986
func ternary(n RECEIVER?) int32 -> n != nil ? n.GetValueOrDefault(FALLBACK)READ : 0
func expression(n RECEIVER?) int32 -> if n != nil { n.GetValueOrDefault(FALLBACK)READ } else { 0 }
func statement(n RECEIVER?) int32 {
    if n != nil { return n.GetValueOrDefault(FALLBACK)READ }
    return 0
}
DIRECT
Console.WriteLine("${ternary(PRESENT)} ${expression(PRESENT)} ${statement(PRESENT)} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`).Replace(
                    "DIRECT",
                    direct
                ).Replace(
                    "RECEIVER",
                    type
                ).Replace("FALLBACK", fallback).Replace("READ", read).Replace("PRESENT", present), fixture.AssemblyPath)
        Assert.Equal(
            if applicable {
                "0" + Environment.NewLine + "0 0 0 0 0 0" + Environment.NewLine
            } else {
                "7 7 7 0 0 0" + Environment.NewLine
            },
            result.Output
        )
    }

    @Theory
    @InlineData("none")
    @InlineData("fixed-input")
    @InlineData("dependent")
    func Impossible_Open_Receiver_Shapes_Are_Pruned_Before_Completion(mode string) {
        let (declaration, receiver, fallback, present, read) = switch mode {
            case "fixed-input": (`public struct Holder<A,B,C,D,E,F,G,H,I,J,K,L,M,N,O,P> {
    public static implicit operator Holder<A,B,C,D,E,F,G,H,I,J,K,L,M,N,O,P>(
        System.Collections.Generic.KeyValuePair<int,A> value) => default;
}
public static class Extensions {
    public static System.Collections.Generic.KeyValuePair<string,int> GetValueOrDefault<A,B,C,D,E,F,G,H,I,J,K,L,M,N,O,P>(
        this Holder<A,B,C,D,E,F,G,H,I,J,K,L,M,N,O,P> value,
        Holder<A,B,C,D,E,F,G,H,I,J,K,L,M,N,O,P> fallback) => new("",99);
}`, "System.Collections.Generic.KeyValuePair[string,int32]", "default(System.Collections.Generic.KeyValuePair[string,int32])", "System.Collections.Generic.KeyValuePair[string,int32](\"\",7)", ".Value")
            case "dependent": (`public struct Input<U> { public int V; public Input(int v) { V = v; } }
public struct Box<A,B,C,D,E,F,G,H,I,J,K,L,M,N,O,U> {
    public static implicit operator Box<A,B,C,D,E,F,G,H,I,J,K,L,M,N,O,U>(Input<U> value) => default;
}
public static class Extensions {
    public static Input<U> GetValueOrDefault<A,B,C,D,E,F,G,H,I,J,K,L,M,N,O,U>(
        this Box<A,B,C,D,E,F,G,H,I,J,K,L,M,N,O,U> value,
        Box<A,B,C,D,E,F,G,H,I,J,K,L,M,N,O,U> fallback)
        where A : U, System.IDisposable => new Input<U>(99);
}`, "Input[string]", "Input[string]()", "Input[string](7)", ".V")
            default: (`
    public struct Holder<A,B,C,D,E,F,G,H,I,J> {}
    public static class Extensions {
        public static int GetValueOrDefault<A,B,C,D,E,F,G,H,I,J>(
            this Holder<A,B,C,D,E,F,G,H,I,J> value, Holder<A,B,C,D,E,F,G,H,I,J> fallback) => 99;
    }
`, "int32", "0", "7", "")
        }
        using let fixture = CSharpFixture("namespace Fixture4986 {" + declaration + "}")
        let result = CompileAndRun((`import System
import Fixture4986
func ternary(n RECEIVER?) int32 -> n != nil ? n.GetValueOrDefault(FALLBACK)READ : 0
func expression(n RECEIVER?) int32 -> if n != nil { n.GetValueOrDefault(FALLBACK)READ } else { 0 }
func statement(n RECEIVER?) int32 {
    if n != nil { return n.GetValueOrDefault(FALLBACK)READ }
    return 0
}
Console.WriteLine("${ternary(PRESENT)} ${expression(PRESENT)} ${statement(PRESENT)} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`).Replace(
                    "RECEIVER",
                    receiver
                ).Replace(
                    "FALLBACK",
                    fallback
                ).Replace(
                    "PRESENT",
                    present
                ).Replace("READ", read), fixture.AssemblyPath, compileInSeparateProcess: true)
        Assert.Equal("7 7 7 0 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("string", false)
    @InlineData("DualBad", false)
    @InlineData("DualGood", true)
    func Fixed_Argument_Constraint_Shapes_Retain_All_Interface_Alternatives(fixedArgument string, applicable bool) {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public interface IProbe<in T,U> {}
    public class DualBad : System.Collections.Generic.IComparer<string>, System.Collections.Generic.IComparer<int> {
        int System.Collections.Generic.IComparer<string>.Compare(string x, string y) => 0;
        int System.Collections.Generic.IComparer<int>.Compare(int x, int y) => 0;
    }
    public class DualGood : System.Collections.Generic.IComparer<string>, System.Collections.Generic.IComparer<System.IO.MemoryStream> {
        int System.Collections.Generic.IComparer<string>.Compare(string x, string y) => 0;
        int System.Collections.Generic.IComparer<System.IO.MemoryStream>.Compare(System.IO.MemoryStream x, System.IO.MemoryStream y) => 0;
    }
    public struct Probe : IProbe<object,` + fixedArgument + `> {
        public int V; public Probe(int v) { V = v; }
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<T,U>(this IProbe<T,U> value,
            System.Collections.Generic.IComparer<T> fallback)
            where T : System.IDisposable where U : System.Collections.Generic.IComparer<T> => new Probe(99);
    }
}`)
        let argument = if applicable {
            "Comparer[System.IO.MemoryStream].Default"
        } else {
            "Probe()"
        }
        let direct = if applicable {
            "func direct(n Probe) int32 -> n.GetValueOrDefault(ARGUMENT).V\nConsole.WriteLine(direct(Probe(7)))"
        } else {
            ""
        }
        let result = CompileAndRun((`import System
import System.Collections.Generic
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(ARGUMENT).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(ARGUMENT).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(ARGUMENT).V }
    return 0
}
DIRECT
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`).Replace("DIRECT", direct).Replace("ARGUMENT", argument), fixture.AssemblyPath)
        Assert.Equal(
            if applicable {
                "99" + Environment.NewLine + "99 99 99 0 0 0" + Environment.NewLine
            } else {
                "7 7 7 0 0 0" + Environment.NewLine
            },
            result.Output
        )
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    func Receiver_Interface_Alternatives_Remain_Available_To_Argument_Inference(applicable bool) {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public interface IProbe<T> {}
    public struct Probe : IProbe<string>, IProbe<` + (
                    if applicable {
                        "System.IO.MemoryStream"
                    } else {
                        "int"
                    }
                ) + `> {
        public int V; public Probe(int v) { V = v; }
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<T>(this IProbe<T> value, T fallback)
            where T : System.IDisposable => new Probe(99);
    }
}`)
        let argument = if applicable {
            "System.IO.MemoryStream()"
        } else {
            "Probe()"
        }
        let direct = if applicable {
            "func direct(n Probe) int32 -> n.GetValueOrDefault(ARGUMENT).V\nConsole.WriteLine(direct(Probe(7)))"
        } else {
            ""
        }
        let result = CompileAndRun((`import System
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(ARGUMENT).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(ARGUMENT).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(ARGUMENT).V }
    return 0
}
DIRECT
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`).Replace("DIRECT", direct).Replace("ARGUMENT", argument), fixture.AssemblyPath)
        Assert.Equal(
            if applicable {
                "99" + Environment.NewLine + "99 99 99 0 0 0" + Environment.NewLine
            } else {
                "7 7 7 0 0 0" + Environment.NewLine
            },
            result.Output
        )
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func Ambiguous_Fixed_Constraints_Retain_Joint_Class_Bounds(applicable bool) {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public interface IProbe<in T,U,V> {}
    public class Left : System.Collections.Generic.IComparer<System.IO.Stream>, System.Collections.Generic.IComparer<System.Exception> {
        int System.Collections.Generic.IComparer<System.IO.Stream>.Compare(System.IO.Stream x, System.IO.Stream y) => 0;
        int System.Collections.Generic.IComparer<System.Exception>.Compare(System.Exception x, System.Exception y) => 0;
    }
    public class Right : System.Collections.Generic.IComparer<RIGHT>, System.Collections.Generic.IComparer<System.Collections.Generic.Dictionary<string,string>> {
        int System.Collections.Generic.IComparer<RIGHT>.Compare(RIGHT x, RIGHT y) => 0;
        int System.Collections.Generic.IComparer<System.Collections.Generic.Dictionary<string,string>>.Compare(
            System.Collections.Generic.Dictionary<string,string> x, System.Collections.Generic.Dictionary<string,string> y) => 0;
    }
    public struct Probe : IProbe<object,Left,Right> {
        public int V; public Probe(int v) { V = v; }
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<T,U,V>(this IProbe<T,U,V> value,
            System.Collections.Generic.IComparer<T> fallback)
            where T : System.IDisposable where U : System.Collections.Generic.IComparer<T>
            where V : System.Collections.Generic.IComparer<T> => new Probe(99);
    }
}`.Replace(
                "RIGHT",
                if applicable {
                    "System.IO.MemoryStream"
                } else {
                    "System.Collections.Generic.List<string>"
                }
            ))
        let argument = if applicable {
            "Comparer[System.IO.MemoryStream].Default"
        } else {
            "Probe()"
        }
        let direct = if applicable {
            "func direct(n Probe) int32 -> n.GetValueOrDefault(ARGUMENT).V\nConsole.WriteLine(direct(Probe(7)))"
        } else {
            ""
        }
        let result = CompileAndRun((`import System
import System.Collections.Generic
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(ARGUMENT).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(ARGUMENT).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(ARGUMENT).V }
    return 0
}
DIRECT
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`).Replace("DIRECT", direct).Replace("ARGUMENT", argument), fixture.AssemblyPath)
        Assert.Equal(
            if applicable {
                "99" + Environment.NewLine + "99 99 99 0 0 0" + Environment.NewLine
            } else {
                "7 7 7 0 0 0" + Environment.NewLine
            },
            result.Output
        )
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func Independent_Lower_Bound_Domains_Are_Pruned_Before_Pin_Search(applicable bool) {
        let slots = "A,B,C,D,E,F,G,H,I,J,K,L,M,N,O,P".Split(',')
        let names = String.Join(",", slots)
        let objects = String.Join(",", slots.Select((slot string) -> "object"))
        let strings = String.Join(",", slots.Select((slot string) -> "string"))
        using let fixture = CSharpFixture((`namespace Fixture4986 {
    public interface ICov<COVARIANT> {}
    public interface IProbe<CONTRAVARIANT,U> {}
    public class Cov : ICov<STRINGS> {}
    public struct Probe : IProbe<OBJECTS,Cov> {
        public int V; public Probe(int v) { V = v; }
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<NAMES,U>(this IProbe<NAMES,U> value, ICov<NAMES> fallback)
            where U : ICov<NAMES> where P : CONSTRAINT => new Probe(99);
    }
}`).Replace(
                    "COVARIANT",
                    String.Join(",", slots.Select((slot string) -> "out " + slot))
                ).Replace(
                    "CONTRAVARIANT",
                    String.Join(",", slots.Select((slot string) -> "in " + slot))
                ).Replace(
                    "STRINGS",
                    strings
                ).Replace(
                    "OBJECTS",
                    objects
                ).Replace(
                    "NAMES",
                    names
                ).Replace(
                    "CONSTRAINT",
                    if applicable {
                        "class"
                    } else {
                        "System.IO.Stream"
                    }
                ))
        let argument = if applicable {
            "Cov()"
        } else {
            "Probe()"
        }
        let direct = if applicable {
            "func direct(n Probe) int32 -> n.GetValueOrDefault(ARGUMENT).V\nConsole.WriteLine(direct(Probe(7)))"
        } else {
            ""
        }
        let result = CompileAndRun((`import System
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(ARGUMENT).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(ARGUMENT).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(ARGUMENT).V }
    return 0
}
DIRECT
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`).Replace("DIRECT", direct).Replace("ARGUMENT", argument), fixture.AssemblyPath, compileInSeparateProcess: true)
        Assert.Equal(
            if applicable {
                "99" + Environment.NewLine + "99 99 99 0 0 0" + Environment.NewLine
            } else {
                "7 7 7 0 0 0" + Environment.NewLine
            },
            result.Output
        )
    }

    @Fact
    func Nested_Invariant_Leaves_Preserve_Contravariant_Inference_Direction() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public struct Probe : System.Collections.Generic.IComparer<System.Collections.Generic.List<string>> {
        public int V; public Probe(int v) { V = v; }
        public int Compare(System.Collections.Generic.List<string> x, System.Collections.Generic.List<string> y) => 0;
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<T>(this System.Collections.Generic.IComparer<System.Collections.Generic.List<T>> value)
            => new Probe(99);
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func direct(n Probe) int32 -> n.GetValueOrDefault().V
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault().V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault().V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault().V }
    return 0
}
Console.WriteLine(direct(Probe(7)))
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("99" + Environment.NewLine + "99 99 99 0 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func Repeated_Variant_Parameters_Keep_Individual_Bounds(applicable bool) {
        using let fixture = CSharpFixture((`namespace Fixture4986 {
    public interface IPair<out A,out B> {}
    public interface IProbe<in T,U> {}
#nullable enable
    public struct Pair : IPair<string,System.Exception> {}
    public struct Probe : IProbe<object,Pair> {
        public int V; public Probe(int v) { V = v; }
    }
#nullable restore
    public static class Extensions {
        public static Probe GetValueOrDefault<T,U>(this IProbe<T,U> value, System.Collections.Generic.IComparer<T> fallback)
            where T : CONSTRAINT where U : IPair<T,T> => new Probe(99);
    }
}`).Replace(
                "CONSTRAINT",
                if applicable {
                    "class"
                } else {
                    "System.IO.Stream"
                }
            ))
        let argument = if applicable {
            "Comparer[object].Default"
        } else {
            "Probe()"
        }
        let direct = if applicable {
            "func direct(n Probe) int32 -> n.GetValueOrDefault(ARGUMENT).V\nConsole.WriteLine(direct(Probe(7)))"
        } else {
            ""
        }
        let result = CompileAndRun((`import System
import System.Collections.Generic
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(ARGUMENT).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(ARGUMENT).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(ARGUMENT).V }
    return 0
}
DIRECT
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`).Replace("DIRECT", direct).Replace("ARGUMENT", argument), fixture.AssemblyPath)
        Assert.Equal(
            if applicable {
                "99" + Environment.NewLine + "99 99 99 0 0 0" + Environment.NewLine
            } else {
                "7 7 7 0 0 0" + Environment.NewLine
            },
            result.Output
        )
    }

    /// Issue #4321: with an oblivious receiver, `T` binds `object!`, so the
    /// contravariant `IComparer[object!]` slot rejects a non-null `Comparer[object]`.
    /// A view cannot insert the nil check that a `object!` value needs before the
    /// comparer reads it. A `Comparer[object?]` accepts the same slot.
    /// `Repeated_Variant_Parameters_Keep_Individual_Bounds` states the receiver's
    /// nullability and keeps the inference bounds it checks.
    @Fact
    func Oblivious_Variant_Receiver_Accepts_Nullable_And_Rejects_NonNull_Comparer_View() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public interface IPair<out A,out B> {}
    public interface IProbe<in T,U> {}
    public struct Pair : IPair<string,System.Exception> {}
    public struct Probe : IProbe<object,Pair> {
        public int V; public Probe(int v) { V = v; }
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<T,U>(this IProbe<T,U> value, System.Collections.Generic.IComparer<T> fallback)
            where T : class where U : IPair<T,T> => new Probe(99);
    }
}`)
        let accepted = CompileAndRun(`import System
import System.Collections.Generic
import Fixture4986
func direct(n Probe) int32 -> n.GetValueOrDefault(Comparer[object?].Default).V
Console.WriteLine(direct(Probe(7)))
`, fixture.AssemblyPath)
        Assert.Equal("99" + Environment.NewLine, accepted.Output)
        let failure = Assert.ThrowsAny[Xunit.Sdk.XunitException](() -> CompileAndRun(`import System.Collections.Generic
import Fixture4986
func direct(n Probe) int32 -> n.GetValueOrDefault(Comparer[object].Default).V
`, fixture.AssemblyPath))
        Assert.Contains(
            "Program.gs(3,51,3,75): error GS0154: Parameter 'fallback' requires a value of type 'System.Collections.Generic.IComparer[object!]!' but was given a value of type 'System.Collections.Generic.Comparer[object]'.",
            failure.Message,
            StringComparison.Ordinal
        )
        Assert.DoesNotContain("GS9998", failure.Message, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func Closed_Covariant_Constructor_Domains_Do_Not_Multiply(applicable bool) {
        let slots = "A,B,C,D,E,F,G,H,I,J,K,L,M,N,O,P".Split(',')
        let names = String.Join(",", slots)
        let constraints = String.Join(" ", slots.Take(15).Select((slot string) -> "where " + slot + " : new()"))
        using let fixture = CSharpFixture((`namespace Fixture4986 {
    public interface IProbe<COVARIANT> {}
    public class Base { public Base() {} }
    public class Mid : Base { public Mid() {} }
    public class Leaf : Mid { public Leaf(int value) {} }
    public struct Probe : IProbe<LEAVES> {
        public int V; public Probe(int v) { V = v; }
    }
    public struct Wide : IProbe<MIDS> {}
    public static class Extensions {
        public static Probe GetValueOrDefault<NAMES>(this IProbe<NAMES> value, IProbe<NAMES> fallback)
            CONSTRAINTS where P : LAST => new Probe(99);
    }
}`).Replace(
                    "COVARIANT",
                    String.Join(",", slots.Select((slot string) -> "out " + slot))
                ).Replace(
                    "LEAVES",
                    String.Join(",", slots.Select((slot string) -> "Leaf"))
                ).Replace(
                    "MIDS",
                    String.Join(",", slots.Select((slot string) -> "Mid"))
                ).Replace(
                    "NAMES",
                    names
                ).Replace(
                    "CONSTRAINTS",
                    constraints
                ).Replace(
                    "LAST",
                    if applicable {
                        "new()"
                    } else {
                        "System.IO.Stream, new()"
                    }
                ))
        let argument = if applicable {
            "Wide()"
        } else {
            "Probe()"
        }
        let direct = if applicable {
            "func direct(n Probe) int32 -> n.GetValueOrDefault(ARGUMENT).V\nConsole.WriteLine(direct(Probe(7)))"
        } else {
            ""
        }
        let result = CompileAndRun((`import System
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(ARGUMENT).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(ARGUMENT).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(ARGUMENT).V }
    return 0
}
DIRECT
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`).Replace("DIRECT", direct).Replace("ARGUMENT", argument), fixture.AssemblyPath, compileInSeparateProcess: true)
        Assert.Equal(
            if applicable {
                "99" + Environment.NewLine + "99 99 99 0 0 0" + Environment.NewLine
            } else {
                "7 7 7 0 0 0" + Environment.NewLine
            },
            result.Output
        )
    }

    @Fact
    func Covariance_Derived_Common_Bounds_Keep_The_Underlying_Member() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public interface IProbe<in T,U,V> {}
    public struct Probe : IProbe<object,System.Collections.Generic.IEnumerable<string>,System.Collections.Generic.IEnumerable<System.Exception>>,
        System.Collections.Generic.IComparer<System.Collections.Generic.IEnumerable<object>> {
        public int V; public Probe(int v) { V = v; }
        public int Compare(System.Collections.Generic.IEnumerable<object> x, System.Collections.Generic.IEnumerable<object> y) => 0;
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<T,U,V>(this IProbe<T,U,V> value, System.Collections.Generic.IComparer<T> fallback)
            where T : System.Collections.Generic.IEnumerable<object> where U : T where V : T => new Probe(99);
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func direct(n Probe) int32 -> n.GetValueOrDefault(Probe()).V
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Probe()).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Probe()).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Probe()).V }
    return 0
}
Console.WriteLine(direct(Probe(7)))
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("99" + Environment.NewLine + "99 99 99 0 0 0" + Environment.NewLine, result.Output)
    }

    @Fact
    func Independent_Tuple_Constructor_Components_Do_Not_Form_A_Cartesian_Product() {
        let indices = Enumerable.Range(0, 17).ToArray()
        let parameters = string.Join(
            ",",
            indices.Select((i int32) -> "T${i}").Concat(Enumerable.Range(0, 16).Select((i int32) -> "U${i}"))
        )
        let receiver = "(" + string.Join(",", indices.Select((i int32) -> "T${i}")) + ")"
        let constraints = string.Join(
            " ",
            Enumerable.Range(0, 16).Select((i int32) -> "where T${i} : IComparable<U${i}>")
        ) +
            " where T16 : System.IO.Stream"
        let type = "(" + string.Join(",", Enumerable.Repeat("(int32,int32)", 17)) + ")"
        let value = "(" + string.Join(",", Enumerable.Repeat("(7,8)", 17)) + ")"
        using let fixture = CSharpFixture(`using System;
namespace Fixture4986 {
    public interface IBounds<` + parameters + `> {}
    public static class Extensions {
        public static ` + receiver + ` GetValueOrDefault<` + parameters + `>(this ` + receiver + ` value, IBounds<` + parameters + `> fallback) ` + constraints + ` => value;
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n ` + type + `?) int32 -> n != nil ? n.GetValueOrDefault(` + value + `).Item1.Item1 : 0
func expression(n ` + type + `?) int32 -> if n != nil { n.GetValueOrDefault(` + value + `).Item1.Item1 } else { 0 }
func statement(n ` + type + `?) int32 {
    if n != nil { return n.GetValueOrDefault(` + value + `).Item1.Item1 }
    return 0
}
Console.WriteLine("${ternary(` + value + `)} ${expression(` + value + `)} ${statement(` + value + `)} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath, compileInSeparateProcess: true)
        Assert.Equal("7 7 7 0 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData(false, 0)
    @InlineData(true, 0)
    @InlineData(false, 12)
    func Constraint_Alternatives_Require_Joint_Support_Without_Multiplying_Independent_Domains(
        applicable bool,
        independent int32
    ) {
        let pairs = Enumerable.Range(0, independent).ToArray()
        let extraParameters = string.Join(",", pairs.Select((index int32) -> "A${index},B${index}"))
        let extraSlots = string.Join(",", pairs.Select((index int32) -> "in A${index},B${index}"))
        let extraArguments = string.Join(",", pairs.Select((index int32) -> "object,UnaryChoice"))
        let variables = string.Join(",", pairs.Select((index int32) -> "A${index}").Append("T").Append("U").Append("V"))
        let fallback = string.Join(
            ",",
            Enumerable.Repeat(
                if applicable {
                    "object"
                } else {
                    "System.IO.MemoryStream"
                },
                independent + 3
            )
        )
        let constraints = string.Join(
            " ",
            pairs.Select((index int32) -> "where B${index} : System.Collections.Generic.IComparer<A${index}>")
        )
        let prefix = func(text string) string {
            return if text.Length == 0 {
                ""
            } else {
                text + ","
            }
        }
        using let fixture = CSharpFixture((`namespace Fixture4986 {
    public interface IChoice<in T,in U> {}
    public interface IProbe<SLOTS> {}
    public interface IBounds<VARIABLES> {}
    public class UnaryChoice : System.Collections.Generic.IComparer<System.IO.Stream>, System.Collections.Generic.IComparer<System.Exception> {
        public int Compare(System.IO.Stream x, System.IO.Stream y) => 0;
        public int Compare(System.Exception x, System.Exception y) => 0;
    }
    public class ChoiceX : IChoice<S,S>, IChoice<System.Exception,System.Exception> {}
    public class ChoiceY : IChoice<S,S>, IChoice<System.Exception,System.Exception> {}
    public class ChoiceZ : ZCHOICES {}
    public struct Probe : IProbe<ARGUMENTS>, IBounds<FALLBACK> {
        public int V; public Probe(int v) { V = v; }
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<PARAMETERS>(this IProbe<PARAMETERS> value, IBounds<VARIABLES> fallback)
            CONSTRAINTS where X : IChoice<T,U> where Y : IChoice<U,V> where Z : IChoice<T,V> => new Probe(99);
    }
}`).Replace(
                    "SLOTS",
                    prefix(extraSlots) + "in T,in U,in V,X,Y,Z"
                ).Replace(
                    "ARGUMENTS",
                    prefix(extraArguments) + "object,object,object,ChoiceX,ChoiceY,ChoiceZ"
                ).Replace(
                    "PARAMETERS",
                    prefix(extraParameters) + "T,U,V,X,Y,Z"
                ).Replace(
                    "VARIABLES",
                    variables
                ).Replace(
                    "FALLBACK",
                    fallback
                ).Replace(
                    "CONSTRAINTS",
                    constraints
                ).Replace(
                    "ZCHOICES",
                    if applicable {
                        "IChoice<S,S>, IChoice<System.Exception,System.Exception>"
                    } else {
                        "IChoice<S,System.Exception>, IChoice<System.Exception,S>"
                    }
                ).Replace(
                    "S,",
                    if applicable {
                        "object,"
                    } else {
                        "System.IO.Stream,"
                    }
                ).Replace(
                    ",S>",
                    if applicable {
                        ",object>"
                    } else {
                        ",System.IO.Stream>"
                    }
                ))
        let direct = if applicable {
            "Console.WriteLine(Probe(7).GetValueOrDefault(Probe()).V)"
        } else {
            ""
        }
        let result = CompileAndRun((`import System
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Probe()).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Probe()).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Probe()).V }
    return 0
}
DIRECT
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`).Replace("DIRECT", direct), fixture.AssemblyPath, compileInSeparateProcess: true)
        Assert.Equal(
            if applicable {
                "99" + Environment.NewLine + "99 99 99 0 0 0" + Environment.NewLine
            } else {
                "7 7 7 0 0 0" + Environment.NewLine
            },
            result.Output
        )
    }

    @Theory
    @InlineData("System.Action<string>", "System.Action<object>")
    @InlineData("System.Func<object>", "System.Func<string>")
    @InlineData("System.Func<object[]>", "System.Func<string[]>")
    @InlineData("object[]", "string[]")
    @InlineData("object[,]", "string[,]")
    @InlineData("object[,,]", "string[,,]")
    func Variant_Sealed_Reference_Bounds_Keep_The_Underlying_Member(receiver string, candidate string) {
        using let fixture = CSharpFixture((`namespace Fixture4986 {
    public interface IProbe<in T,U> {}
    public struct Probe : IProbe<RECEIVER,System.Collections.Generic.Comparer<CANDIDATE>>, System.Collections.Generic.IComparer<CANDIDATE> {
        public int V; public Probe(int v) { V = v; }
        public int Compare(CANDIDATE x, CANDIDATE y) => 0;
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<T,U>(this IProbe<T,U> value, System.Collections.Generic.IComparer<T> fallback)
            where U : System.Collections.Generic.IComparer<T> => new Probe(99);
    }
}`).Replace("RECEIVER", receiver).Replace("CANDIDATE", candidate))
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Probe()).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Probe()).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Probe()).V }
    return 0
}
Console.WriteLine(Probe(7).GetValueOrDefault(Probe()).V)
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("99" + Environment.NewLine + "99 99 99 0 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("object[]", "string[]")
    @InlineData("object[,]", "string[,]")
    func Fixed_Lower_Bounds_Use_Clr_Reference_Variance(receiver string, candidate string) {
        using let fixture = CSharpFixture((`namespace Fixture4986 {
    public interface IProbe<in T,U,V> {}
    public struct Probe : IProbe<RECEIVER,System.Collections.Generic.Comparer<CANDIDATE>,CANDIDATE>, System.Collections.Generic.IComparer<CANDIDATE> {
        public int V; public Probe(int value) { V = value; }
        public int Compare(CANDIDATE x, CANDIDATE y) => 0;
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<T,U,V>(this IProbe<T,U,V> value, System.Collections.Generic.IComparer<T> fallback)
            where U : System.Collections.Generic.IComparer<T> where V : T => new Probe(99);
    }
}`).Replace("RECEIVER", receiver).Replace("CANDIDATE", candidate))
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Probe()).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Probe()).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Probe()).V }
    return 0
}
Console.WriteLine(Probe(7).GetValueOrDefault(Probe()).V)
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("99" + Environment.NewLine + "99 99 99 0 0 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData("System.Action<string>", "System.Action<System.Exception>", "System.Action<object>", 0)
    @InlineData("System.Func<IFoo>", "System.Func<IBar>", "System.Func<Both>", 0)
    @InlineData("System.Func<IFoo>", "System.Func<IBar>", "System.Func<Both>", 12)
    @InlineData("IFoo[,]", "IBar[,]", "Both[,]", 0)
    @InlineData(
        "System.Func<object[]>",
        "System.Func<System.Collections.Generic.IList<string>>",
        "System.Func<string[]>",
        0
    )
    @InlineData(
        "System.Func<object[]>",
        "System.Func<System.Collections.Generic.IEnumerable<string>>",
        "System.Func<string[]>",
        0
    )
    func Variant_Reference_Upper_Bounds_Can_Refine_Together(first string, second string, common string, depth int32) {
        var first = first
        var second = second
        var common = common
        for var i = 0; i < depth; i++ {
            first = "System.Func<" + first + ">"
            second = "System.Func<" + second + ">"
            common = "System.Func<" + common + ">"
        }
        using let fixture = CSharpFixture((`namespace Fixture4986 {
    public interface IFoo {}
    public interface IBar {}
    public sealed class Both : IFoo,IBar {}
    public interface IProbe<in T,in U> {}
    public interface IBounds<in T,in U> {}
    public struct Probe : IProbe<FIRST,SECOND>, IBounds<COMMON,COMMON> {
        public int V; public Probe(int v) { V = v; }
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<T,U>(this IProbe<T,U> value, IBounds<T,U> fallback)
            where T : U => new Probe(99);
    }
}`).Replace("FIRST", first).Replace("SECOND", second).Replace("COMMON", common))
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Probe()).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Probe()).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Probe()).V }
    return 0
}
Console.WriteLine(Probe(7).GetValueOrDefault(Probe()).V)
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath, compileInSeparateProcess: true)
        Assert.Equal("99" + Environment.NewLine + "99 99 99 0 0 0" + Environment.NewLine, result.Output)
    }

    @Fact
    func Nested_Fallbacks_Have_Linear_Binding_Work() {
        let source = func(depth int32) string {
            var nested = "0"
            for var i = 0; i < depth; i++ {
                nested = "n.GetValueOrDefault(" + nested + ")"
            }
            return (`import System
func nested(n int32?) int32 -> n != nil ? ` + nested + ` : -1
Console.WriteLine("${nested(9)} ${nested(nil)}")
`)
        }
        // ADR-0238: binding work is measured in compiler events, not elapsed time.
        let violations = CompilerEventRecorder.GrowthViolations(
            "issue4986-fallbacks",
            (depth int32) -> {
                using let peStream = MemoryStream()
                Assert.True(Compilation(SyntaxTree.Parse(SourceText.From(source(depth)))).Emit(peStream).Success)
            },
            11
        )
        Assert.True(violations.Count == 0, "Superlinear nested fallback binding:\n" + string.Join("\n", violations))
        let result = CompileAndRun(source(22))
        Assert.Equal("9 -1" + Environment.NewLine, result.Output)
    }

    @Fact
    func Argument_Ambiguity_Diagnostics_Are_Not_Discarded() {
        using let fixture = CSharpFixture(
            "namespace Alpha4986 { public static class Thing { public static string Name() => \"alpha\"; } } " +
                "namespace Beta4986 { public static class Thing { public static string Name() => \"beta\"; } }"
        )
        let result = Compile(`import Alpha4986
import Beta4986
func pick(n int32?) int32 -> n != nil ? n.GetValueOrDefault(Thing.Name().Length) : 0
`, fixture.AssemblyPath)
        Assert.NotEqual(0, result.ExitCode)
        Assert.True(Regex.IsMatch(result.Output, `\(3,61,3,66\): error GS0547:`), result.Output)
        Assert.Contains("Alpha4986.Thing", result.Output, StringComparison.Ordinal)
        Assert.Contains("Beta4986.Thing", result.Output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("struct Point { var X int32 }", "Point")
    @InlineData("enum Color { Red, Green }", "Color")
    func User_Value_Nullable_Method_Groups_Do_Not_Bind_Open_Methods(declaration string, typeName string) {
        let result = Compile(declaration + "\nfunc capture(p " + typeName + `?) int32 {
    let f () -> int32 = p.GetHashCode
    return f()
}
`)
        Assert.NotEqual(0, result.ExitCode)
        Assert.True(Regex.IsMatch(result.Output, `\(3,27,3,38\): error GS0158: [^\n]*GetHashCode`), result.Output)
    }

    /// Both the `Nullable<T>.Value` storage fallback and a narrowed struct's
    /// own `Value` member work inside an expression-tree lambda (#4986, #4974).
    @Fact
    func Storage_Read_Works_In_An_Expression_Tree() {
        let result = CompileAndRun(`import System
import System.Linq.Expressions
struct Box {
    var Value int32
}
let e Expression[Func[int32?, int32]] = (v int32?) -> v != nil ? v.Value + 1 : 0
let h Expression[Func[int32?, bool]] = (v int32?) -> if v != nil { v.HasValue } else { false }
let b Expression[Func[Box?, int32]] = (x Box?) -> x != nil ? x.Value + 1 : 0
Console.WriteLine("${e.Compile()(4)} ${e.Compile()(nil)} ${h.Compile()(1)} ${h.Compile()(nil)} ${b.Compile()(Box{Value: 6})} ${b.Compile()(nil)}")
`)
        Assert.Equal("5 0 True False 7 0" + Environment.NewLine, result.Output)
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    func Enclosing_Refinement_Bounds_Keep_Parameter_Equations(transitive bool, compatible bool) {
        using let fixture = CSharpFixture((`namespace Fixture4986 {
    public interface IProbe<in T,in U,in V> {}
    public interface IBounds<in T,in U,in V> {}
    public struct Probe : IProbe<ELEMENT[],System.IO.Stream,System.IO.Stream>, IBounds<object,object,object> {
        public int V; public Probe(int v) { V = v; }
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<T,U,V>(this IProbe<T,U,V> value, IBounds<T,U,V> fallback)
            where T : System.Collections.Generic.IList<U> UBOUND where V : System.IO.Stream => new Probe(99);
    }
}`).Replace(
                "ELEMENT",
                if compatible {
                    "System.IO.Stream"
                } else {
                    "System.Exception"
                }
            )
                .Replace(
                    "UBOUND",
                    if transitive {
                        "where U : V"
                    } else {
                        "where U : System.IO.Stream"
                    }
                ))
        let direct = if compatible {
            "Console.WriteLine(Probe(7).GetValueOrDefault(Probe()).V)"
        } else {
            ""
        }
        let result = CompileAndRun((`import System
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Probe()).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Probe()).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Probe()).V }
    return 0
}
DIRECT
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`).Replace("DIRECT", direct), fixture.AssemblyPath, compileInSeparateProcess: true)
        Assert.Equal(
            if compatible {
                "99" + Environment.NewLine + "99 99 99 0 0 0" + Environment.NewLine
            } else {
                "7 7 7 0 0 0" + Environment.NewLine
            },
            result.Output
        )
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func Jagged_Refinement_Slots_Keep_Separate_Element_Equations(compatible bool) {
        using let fixture = CSharpFixture((`namespace Fixture4986 {
    public interface IProbe<in T,in U,in V> {}
    public interface IBounds<in T,in U,in V> {}
    public struct Probe : IProbe<ELEMENT[][],object,object>, IBounds<System.IO.Stream[][],System.IO.Stream[],System.IO.Stream> {
        public int V; public Probe(int v) { V = v; }
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<T,U,V>(this IProbe<T,U,V> value, IBounds<T,U,V> fallback)
            where T : System.Collections.Generic.IList<U>
            where U : System.Collections.Generic.IList<V>
            where V : System.IO.Stream => new Probe(99);
    }
}`).Replace(
                "ELEMENT",
                if compatible {
                    "System.IO.Stream"
                } else {
                    "System.Exception"
                }
            ))
        let direct = if compatible {
            "Console.WriteLine(Probe(7).GetValueOrDefault(Probe()).V)"
        } else {
            ""
        }
        let result = CompileAndRun((`import System
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Probe()).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Probe()).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Probe()).V }
    return 0
}
DIRECT
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`).Replace("DIRECT", direct), fixture.AssemblyPath, compileInSeparateProcess: true)
        Assert.Equal(
            if compatible {
                "99" + Environment.NewLine + "99 99 99 0 0 0" + Environment.NewLine
            } else {
                "7 7 7 0 0 0" + Environment.NewLine
            },
            result.Output
        )
    }

    @Fact
    func Open_Array_Upper_Bounds_Use_Structural_Refinement() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public interface IProbe<in T,in U> {}
    public interface IBounds<T,U> {}
#nullable enable
    public struct Bounds : IBounds<System.IO.Stream[][],System.IO.Stream> {}
    public struct Probe : IProbe<object[][],object> {
        public int V; public Probe(int v) { V = v; }
    }
    public struct SelfProbe : IProbe<object[][],object>, IBounds<System.IO.Stream[][],System.IO.Stream> {
        public int V; public SelfProbe(int v) { V = v; }
    }
#nullable restore
    public static class Extensions {
        public static Probe GetValueOrDefault<T,U>(this IProbe<T,U> value, IBounds<T,U> fallback)
            where T : System.Collections.Generic.IEnumerable<U[]>
            where U : System.IO.Stream => new Probe(99);
    }
}`)
        // An invalid argument must not hide an admissible extension's name.
        let direct = Compile(`import Fixture4986
func direct(n Probe) int32 -> n.GetValueOrDefault(Probe()).V
`, fixture.AssemblyPath)
        Assert.NotEqual(0, direct.ExitCode)
        Assert.Contains(": error GS0159:", direct.Output, StringComparison.Ordinal)
        let narrowed = Compile(`import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Probe()).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Probe()).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Probe()).V }
    return 0
}
`, fixture.AssemblyPath)
        Assert.NotEqual(0, narrowed.ExitCode)
        Assert.Equal(3, Regex.Matches(narrowed.Output, ": error GS0159:").Count)
        let result = CompileAndRun(`import System
import System.IO
import Fixture4986
func direct(n Probe) int32 -> n.GetValueOrDefault(Bounds()).V
func selfDirect(n SelfProbe) int32 -> n.GetValueOrDefault(SelfProbe()).V
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Bounds()).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Bounds()).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Bounds()).V }
    return 0
}
Console.WriteLine("${direct(Probe(7))} ${selfDirect(SelfProbe(7))} ${Probe(7).GetValueOrDefault[[][]Stream,Stream](Bounds()).V}")
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath, compileInSeparateProcess: true)
        Assert.Equal("99 99 99" + Environment.NewLine + "99 99 99 0 0 0" + Environment.NewLine, result.Output)
    }

    @Fact
    func Contravariant_Array_Receiver_Infers_Extension_From_Fallback() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public struct Probe : System.Collections.Generic.IComparer<object[]> {
        public int Compare(object[] x, object[] y) => 0;
    }
    public static class Extensions {
        public static System.Collections.Generic.IComparer<string[]> Fallback =>
            System.Collections.Generic.Comparer<string[]>.Default;
        public static int GetValueOrDefault<T>(
            this System.Collections.Generic.IComparer<T> value,
            System.Collections.Generic.IComparer<T> fallback)
            where T : System.Collections.Generic.IEnumerable<string> => 99;
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func direct(n Probe) int32 -> n.GetValueOrDefault(Extensions.Fallback)
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Extensions.Fallback) : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Extensions.Fallback) } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Extensions.Fallback) }
    return 0
}
Console.WriteLine(direct(Probe()))
Console.WriteLine("${ternary(Probe())} ${expression(Probe())} ${statement(Probe())} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath)
        Assert.Equal("99" + Environment.NewLine + "99 99 99 0 0 0" + Environment.NewLine, result.Output)
    }

    @Fact
    func Nested_Contravariant_And_Upper_Lower_Bounds_Fix_To_Common_Target() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public static class Probes {
        public static System.Collections.Generic.IComparer<System.Collections.Generic.IComparer<object>> Nested =>
            System.Collections.Generic.Comparer<System.Collections.Generic.IComparer<object>>.Default;
        public static string DoubleContravariantFirst<T>(
            System.Collections.Generic.IComparer<System.Collections.Generic.IComparer<T>> comparer,
            T value) => typeof(T).FullName ?? "";
        public static string DoubleContravariantSecond<T>(
            T value,
            System.Collections.Generic.IComparer<System.Collections.Generic.IComparer<T>> comparer) => typeof(T).FullName ?? "";
        public static string UpperAndLowerWithConstructorConstraint<T>(
            System.Collections.Generic.IComparer<T> comparer,
            T value) where T : new() => typeof(T).FullName ?? "";
        public static R SelectAfterExactAndUpper<T, R>(
            System.Collections.Generic.IList<T> items,
            System.Collections.Generic.IComparer<T> comparer,
            System.Func<T, R> selector) => selector(items[0]);
        public static string JoinCovariantArrayLowerBounds<T>(
            System.Collections.Generic.IEnumerable<T> left,
            System.Collections.Generic.IEnumerable<T> right) => typeof(T).FullName ?? "";
        public static System.Collections.Generic.IComparer<object> MakeObjectComparer() =>
            System.Collections.Generic.Comparer<object>.Default;
        public static string InferFromListAndComparerFactory<T>(
            System.Collections.Generic.IList<T> items,
            System.Func<System.Collections.Generic.IComparer<T>> factory) => typeof(T).FullName ?? "";
#nullable enable
        public static T EchoJoinedBounds<T>(
            System.Collections.Generic.IEnumerable<T> items,
            System.Collections.Generic.IComparer<T> comparer) => default!;
#nullable restore
    }
}`)
        let result = CompileAndRun(`import System
import System.Collections.Generic
import Fixture4986
Console.WriteLine(Probes.DoubleContravariantFirst(Probes.Nested, "x"))
Console.WriteLine(Probes.DoubleContravariantSecond("x", Probes.Nested))
Console.WriteLine(Probes.UpperAndLowerWithConstructorConstraint(Comparer[object].Default, "x"))
let items = List[string](){"hello"}
Console.WriteLine(Probes.SelectAfterExactAndUpper(items, Comparer[object].Default, x -> x.Length))
let left IEnumerable[[]string] = List[[]string]()
let right IEnumerable[[]object] = List[[]object]()
Console.WriteLine(Probes.JoinCovariantArrayLowerBounds(left, right))
Console.WriteLine(Probes.JoinCovariantArrayLowerBounds(right, left))
Console.WriteLine(Probes.InferFromListAndComparerFactory(items, Probes.MakeObjectComparer))
`, fixture.AssemblyPath)
        Assert.Equal(
            "System.Object" +
                Environment.NewLine +
                "System.Object" +
                Environment.NewLine +
                "System.Object" +
                Environment.NewLine +
                "5" +
                Environment.NewLine +
                "System.Object[]" +
                Environment.NewLine +
                "System.Object[]" +
                Environment.NewLine +
                "System.String" +
                Environment.NewLine,
            result.Output
        )
        let nullableRefMismatch = Compile(`import System.Collections.Generic
import Fixture4986
func mismatchRef(items IEnumerable[string?], comparer IComparer[object]) object ->
    Probes.EchoJoinedBounds(items, comparer)
`, fixture.AssemblyPath)
        Assert.NotEqual(0, nullableRefMismatch.ExitCode)
        Assert.True(
            Regex.IsMatch(
                nullableRefMismatch.Output,
                `\(4,12,4,45\): error GS0159: Cannot find function EchoJoinedBounds\.`
            ),
            nullableRefMismatch.Output
        )
        let nullableElementMismatch = Compile(`import System.Collections.Generic
import Fixture4986
func mismatch(items IEnumerable[[]string?], comparer IComparer[[]object]) []object ->
    Probes.EchoJoinedBounds(items, comparer)
`, fixture.AssemblyPath)
        Assert.NotEqual(0, nullableElementMismatch.ExitCode)
        Assert.True(
            Regex.IsMatch(
                nullableElementMismatch.Output,
                `\(4,12,4,45\): error GS0159: Cannot find function EchoJoinedBounds\.`
            ),
            nullableElementMismatch.Output
        )
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func Tuple_Element_Widening_Satisfies_Ambiguous_Contravariant_Constraints(applicable bool) {
        using let fixture = CSharpFixture(`using System;
namespace TupleChoices {
    public interface IFoo<in T> {}
    public interface IBar<in T> {}
    public interface IBounds<T> {}
    public class Foo : IFoo<(int,int)>, IFoo<(long,long)> {}
    public class Bar : IBar<BAR1>, IBar<(double,double)> {}
    public class Bounds : IBounds<(long,long)> {}
    public static class Extensions {
        public static ((int,int),V,W) GetValueOrDefault<T,V,W>(
            this (T,V,W) value, IBounds<T> fallback)
            where T : struct, IComparable<T>
            where V : IFoo<T> where W : IBar<T>
            => ((99,0), value.Item2, value.Item3);
    }
}`.Replace(
                "BAR1",
                if applicable {
                    "(long,long)"
                } else {
                    "(decimal,decimal)"
                }
            ))
        let argument = if applicable {
            "Bounds()"
        } else {
            "((0, 0), Foo(), Bar())"
        }
        let direct = if applicable {
            "func direct(n ((int32,int32),Foo,Bar)) int32 -> n.GetValueOrDefault(Bounds()).Item1.Item1\nConsole.WriteLine(direct(((7,8), Foo(), Bar())))"
        } else {
            ""
        }
        let result = CompileAndRun((`import System
import TupleChoices
func ternary(n ((int32,int32),Foo,Bar)?) int32 -> n != nil ? n.GetValueOrDefault(ARGUMENT).Item1.Item1 : 0
func expression(n ((int32,int32),Foo,Bar)?) int32 -> if n != nil { n.GetValueOrDefault(ARGUMENT).Item1.Item1 } else { 0 }
func statement(n ((int32,int32),Foo,Bar)?) int32 {
    if n != nil { return n.GetValueOrDefault(ARGUMENT).Item1.Item1 }
    return 0
}
DIRECT
let sample = ((7,8), Foo(), Bar())
Console.WriteLine("${ternary(sample)} ${expression(sample)} ${statement(sample)} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`).Replace("DIRECT", direct).Replace("ARGUMENT", argument), fixture.AssemblyPath)
        Assert.Equal(
            if applicable {
                "99" + Environment.NewLine + "99 99 99 0 0 0" + Environment.NewLine
            } else {
                "7 7 7 0 0 0" + Environment.NewLine
            },
            result.Output
        )
    }

    @Fact
    func Issue5030_Imported_Nullable_Tuple_GetValueOrDefault_With_Tuple_Fallback() {
        for arrayShape in[]string{"string[]", "string[,]"} {
            let emptyArray = if arrayShape == "string[]" {
                "new string[1]"
            } else {
                "new string[1,1]"
            }
            let gsLiteralFallback = if arrayShape == "string[]" {
                `([]string{"x"}, 0)`
            } else {
                `([1, 1]string{"x"}, 0)`
            }
            let genericArray = arrayShape.Replace("string", "T")
            for includeExtension in[]bool{false, true} {
                let extensionMethod = if includeExtension {
                    "public static (" +
                        arrayShape +
                        ",int) GetValueOrDefault<T>(this (" +
                        genericArray +
                        ",int) value, T fallback) where T : new() => (" +
                        emptyArray +
                        ",99);"
                } else {
                    ""
                }
                using let fixture = CSharpFixture(`namespace Fixture4986 {
    public static class Extensions {
        public static (` + arrayShape + `,int)? Stored(bool present) =>
            present ? (` + emptyArray + `,7) : ((` + arrayShape + `,int)?)null;
        public static ((` + arrayShape + `,int),bool)? StoredNested(bool present) =>
            present ? ((` + emptyArray + `,7),true) : (((` + arrayShape + `,int),bool)?)null;
        public static (` + arrayShape + `,int,int,int,int,int,int,` + arrayShape + `)? StoredLong(bool present) =>
            present ? (` + emptyArray + `,1,2,3,4,5,7,` + emptyArray + `) : ((` + arrayShape + `,int,int,int,int,int,int,` + arrayShape + `)?)null;
        public static (` + arrayShape + `,int) Fallback() => (` + emptyArray + `,0);
        public static ((` + arrayShape + `,int),bool) FallbackNested() => ((` + emptyArray + `,0),false);
        public static (` + arrayShape + `,int,int,int,int,int,int,` + arrayShape + `) FallbackLong() =>
            (` + emptyArray + `,0,0,0,0,0,0,` + emptyArray + `);
        public static int Oracle() =>
            Stored(true).GetValueOrDefault(Fallback()).Item2;
        ` + extensionMethod + `
    }
}`)
                let result = CompileAndRun(`import System
import Fixture4986
func unguarded(present bool) int32 {
    let n = Extensions.Stored(present)
    return n.GetValueOrDefault(Extensions.Fallback()).Item2
}
func unguardedLiteral(present bool) int32 {
    let n = Extensions.Stored(present)
    return n.GetValueOrDefault(` + gsLiteralFallback + `).Item2
}
func unguardedNoArg(present bool) int32 {
    let n = Extensions.Stored(present)
    return n.GetValueOrDefault().Item2
}
func ternary(present bool) int32 {
    let n = Extensions.Stored(present)
    return n != nil ? n.GetValueOrDefault(Extensions.Fallback()).Item2 : 0
}
func expression(present bool) int32 {
    let n = Extensions.Stored(present)
    return if n != nil { n.GetValueOrDefault(Extensions.Fallback()).Item2 } else { 0 }
}
func statement(present bool) int32 {
    let n = Extensions.Stored(present)
    if n != nil {
        return n.GetValueOrDefault(Extensions.Fallback()).Item2
    }
    return 0
}
func valueAndHasValue(present bool) int32 {
    let n = Extensions.Stored(present)
    let u = if n.HasValue { n.Value.Item2 } else { 0 }
    let g = n != nil ? (n.HasValue ? n.Value.Item2 : -1) : 0
    return u + g
}
func nestedAndLong(present bool) int32 {
    let nested = Extensions.StoredNested(present)
    let longTuple = Extensions.StoredLong(present)
    let a = nested != nil ? nested.GetValueOrDefault(Extensions.FallbackNested()).Item1.Item2 : nested.GetValueOrDefault(Extensions.FallbackNested()).Item1.Item2
    let b = longTuple != nil ? longTuple.GetValueOrDefault(Extensions.FallbackLong()).Item7 : longTuple.GetValueOrDefault(Extensions.FallbackLong()).Item7
    return a + b
}
Console.WriteLine("${Extensions.Oracle()} ${unguarded(true)} ${unguarded(false)} ${unguardedLiteral(true)} ${unguardedLiteral(false)} ${unguardedNoArg(true)} ${unguardedNoArg(false)} ${ternary(true)} ${ternary(false)} ${expression(true)} ${expression(false)} ${statement(true)} ${statement(false)} ${valueAndHasValue(true)} ${valueAndHasValue(false)} ${nestedAndLong(true)} ${nestedAndLong(false)}")
`, fixture.AssemblyPath)
                Assert.Equal("7 7 0 7 0 7 0 7 0 7 0 7 0 14 0 14 0" + Environment.NewLine, result.Output)
            }
        }
    }

    @Fact
    func Issue5030_Array_To_Interface_Tuple_Fallback_And_Nullable_Value_Element_Extension_Probe() {
        using let fixture = CSharpFixture(`using System.Collections.Generic;
namespace Fixture4986 {
    public static class Extensions {
        public static (IList<string>, int)? StoredInterface(bool present) =>
            present ? (new string[1], 7) : ((IList<string>, int)?)null;
        public static List<(IList<string>, int)?> StoredInterfaceList() =>
            new List<(IList<string>, int)?> { (new string[1], 7) };
        public static int CountNullableTuples(this IEnumerable<(IList<string>, int)?> items) =>
            items is ICollection<(IList<string>, int)?> c ? c.Count : 0;
        public static (int?, string[])? StoredNullableElement(bool present) =>
            present ? (7, new string[1]) : ((int?, string[])?)null;
        public static (int, int) GetValueOrDefault<T>(this (T?, string[]) value)
            where T : struct => (99, 99);
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func ifaceUnguarded(present bool) int32 {
    let n = Extensions.StoredInterface(present)
    return n.GetValueOrDefault(([]string{"x"}, 0)).Item2
}
func ifaceGuarded(present bool) int32 {
    let n = Extensions.StoredInterface(present)
    return n != nil ? n.GetValueOrDefault(([]string{"x"}, 0)).Item2 : 0
}
func ifaceListCount() int32 {
    let items = Extensions.StoredInterfaceList()
    return items.CountNullableTuples()
}
func nullableElemImported(present bool) int32 {
    let n = Extensions.StoredNullableElement(present)
    return n != nil ? n.GetValueOrDefault().Item1 : 0
}
func nullableElemSymbolic(present bool) int32 {
    let v int32? = 7
    let n (int32?, []string?)? = if present { (v, []string?{"a"}) } else { nil }
    return n != nil ? n.GetValueOrDefault().Item1 : 0
}
func openStructTuple[T struct](x T?) {
    Console.WriteLine((x, 0))
}
openStructTuple[int32](5)
Console.WriteLine("${ifaceUnguarded(true)} ${ifaceUnguarded(false)} ${ifaceGuarded(true)} ${ifaceGuarded(false)} ${ifaceListCount()} ${nullableElemImported(true)} ${nullableElemImported(false)} ${nullableElemSymbolic(true)} ${nullableElemSymbolic(false)}")
`, fixture.AssemblyPath)
        Assert.Equal("(5, 0)" + Environment.NewLine + "7 0 7 0 1 99 0 99 0" + Environment.NewLine, result.Output)
    }

    @Fact
    func Recursive_Array_Upper_Bound_Keeps_Nullable_Storage_Fallback() {
        using let fixture = CSharpFixture(`namespace Fixture4986 {
    public interface IProbe<in T> {}
    public interface IBounds<in T> {}
    public struct Probe : IProbe<object[][]>, IBounds<object> {
        public int V; public Probe(int v) { V = v; }
    }
    public static class Extensions {
        public static Probe GetValueOrDefault<T>(this IProbe<T> value, IBounds<T> fallback)
            where T : System.Collections.Generic.IEnumerable<T[]> => new Probe(99);
    }
}`)
        let result = CompileAndRun(`import System
import Fixture4986
func ternary(n Probe?) int32 -> n != nil ? n.GetValueOrDefault(Probe()).V : 0
func expression(n Probe?) int32 -> if n != nil { n.GetValueOrDefault(Probe()).V } else { 0 }
func statement(n Probe?) int32 {
    if n != nil { return n.GetValueOrDefault(Probe()).V }
    return 0
}
Console.WriteLine("${ternary(Probe(7))} ${expression(Probe(7))} ${statement(Probe(7))} ${ternary(nil)} ${expression(nil)} ${statement(nil)}")
`, fixture.AssemblyPath, compileInSeparateProcess: true)
        Assert.Equal("7 7 7 0 0 0" + Environment.NewLine, result.Output)
    }

    shared {
        /// Compiles a library with an optional extra reference and returns the
        /// driver's exit code and output, without running anything.
        private func Compile(source string, reference string? = nil)(ExitCode int32, Output string) {
            let outputDirectory = Path.Combine(
                AppContext.BaseDirectory,
                "Issue4986NarrowedNullableMemberTests",
                Guid.NewGuid().ToString("N")
            )
            Directory.CreateDirectory(outputDirectory)
            try {
                let sourcePath = Path.Combine(outputDirectory, "Library.gs")
                File.WriteAllText(sourcePath, source)
                using let standardOut = StringWriter()
                using let standardError = StringWriter()
                let previousOut = Console.Out
                let previousError = Console.Error
                Console.SetOut(standardOut)
                Console.SetError(standardError)
                var exitCode int32
                try {
                    let arguments = List[string](
                        []string{
                            "/out:" + Path.Combine(outputDirectory, "Library.dll"),
                            "/target:library",
                            "/targetframework:net10.0",
                            sourcePath
                        }
                    )
                    if reference != nil {
                        arguments.Add("/reference:" + reference)
                    }
                    exitCode = Program.Main(arguments.ToArray())
                } finally {
                    Console.SetOut(previousOut)
                    Console.SetError(previousError)
                }
                return (exitCode, standardOut.ToString() + standardError.ToString())
            } finally {
                try {
                    Directory.Delete(outputDirectory, recursive: true)
                } catch { }
            }
        }

        /// Compiles through the real driver, verifies IL, and executes.
        private func CompileAndRun(source string, reference string? = nil, compileInSeparateProcess bool = false)(
            Output string,
            CompilerOutput string
        ) {
            let outputDirectory = Path.Combine(
                AppContext.BaseDirectory,
                "Issue4986NarrowedNullableMemberTests",
                Guid.NewGuid().ToString("N")
            )
            Directory.CreateDirectory(outputDirectory)
            try {
                let sourcePath = Path.Combine(outputDirectory, "Program.gs")
                let outputPath = Path.Combine(outputDirectory, "Issue4986.dll")
                File.WriteAllText(sourcePath, source)
                using let standardOut = StringWriter()
                using let standardError = StringWriter()
                let previousOut = Console.Out
                let previousError = Console.Error
                Console.SetOut(standardOut)
                Console.SetError(standardError)
                var exitCode int32
                try {
                    let arguments = List[string](
                        []string{"/out:" + outputPath, "/target:exe", "/targetframework:net10.0", sourcePath}
                    )
                    if reference != nil {
                        arguments.Add("/reference:" + reference)
                        File.Copy(reference, Path.Combine(outputDirectory, Path.GetFileName(reference)))
                    }
                    if compileInSeparateProcess {
                        let compileInfo = ProcessStartInfo("dotnet"){
                            RedirectStandardOutput = true,
                            RedirectStandardError = true,
                            UseShellExecute = false,
                            WorkingDirectory = outputDirectory
                        }
                        compileInfo.ArgumentList.Add("exec")
                        compileInfo.ArgumentList.Add("--runtimeconfig")
                        compileInfo.ArgumentList.Add(
                            Path.Combine(AppContext.BaseDirectory, "GSharp.Compiler.Tests.runtimeconfig.json")
                        )
                        compileInfo.ArgumentList.Add("--depsfile")
                        compileInfo.ArgumentList.Add(
                            Path.Combine(AppContext.BaseDirectory, "GSharp.Compiler.Tests.deps.json")
                        )
                        compileInfo.ArgumentList.Add(typeof(Program).Assembly.Location)
                        for argument in arguments {
                            compileInfo.ArgumentList.Add(argument)
                        }
                        let (code, stdout, stderr) = IlVerifier.RunProcess(compileInfo, outputPath, 300_000)
                        exitCode = code
                        Console.Write(stdout)
                        Console.Error.Write(stderr)
                    } else {
                        exitCode = Program.Main(arguments.ToArray())
                    }
                } finally {
                    Console.SetOut(previousOut)
                    Console.SetError(previousError)
                }
                Assert.True(exitCode == 0, (`gsc failed (exit ` + "$exitCode" + `):
stdout:
` + "$standardOut" + `
stderr:
` + "$standardError"))
                IlVerifier.Verify(
                    outputPath,
                    if reference != nil {
                        []string{reference}
                    } else {
                        Array.Empty[string]()
                    }
                )
                let startInfo = ProcessStartInfo("dotnet"){
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false,
                    WorkingDirectory = outputDirectory
                }
                startInfo.ArgumentList.Add("exec")
                startInfo.ArgumentList.Add("--runtimeconfig")
                startInfo.ArgumentList.Add(Path.ChangeExtension(outputPath, ".runtimeconfig.json"))
                startInfo.ArgumentList.Add(outputPath)
                let (sampleExit, stdout, stderr) = IlVerifier.RunProcess(startInfo, outputPath, 300_000)
                Assert.True(sampleExit == 0, (`sample exited ` + "$sampleExit" + `
stdout:
` + "$stdout" + `
stderr:
` + "$stderr"))
                return (
                    stdout.ReplaceLineEndings(Environment.NewLine),
                    standardOut.ToString() + standardError.ToString()
                )
            } finally {
                try {
                    Directory.Delete(outputDirectory, recursive: true)
                } catch { }
            }
        }
    }
}
