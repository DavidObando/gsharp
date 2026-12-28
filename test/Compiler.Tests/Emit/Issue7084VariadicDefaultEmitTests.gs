package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Text
import Xunit

class Issue7084VariadicDefaultEmitTests {
    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func BranchyDefaultsUseTheExpandedElementType(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Collections.Generic

func N(xs ...int32?) int32? -> xs[0]
func O(xs ...object?) object? -> xs[0]
func D(xs ...DateTime) DateTime -> xs[0]
func L(xs ...List[decimal?]) decimal? -> xs[0]
func S(xs ...ReadOnlySpan[int32?]) int32? -> xs[0]
class Box {
    var Value int32?
    init(xs ...int32?) { Value = xs[0] }
}
delegate Take(xs ...int32?) int32?;
let take Take = (xs) -> xs[0]
var c = true
var v int32? = 7
let day = DateTime(2000, 1, 1)

Console.WriteLine(N(if c { 7 } else { default }) == 7)
Console.WriteLine(N(if c { default } else { 7 }) == nil)
Console.WriteLine(O(if c { "yes" } else { default }) == "yes")
Console.WriteLine(D(if c { day } else { default }) == day)
Console.WriteLine(L(if c { 7m } else { default }) == 7m)
Console.WriteLine(S(switch c { case true: 7 default: default }) == 7)
Console.WriteLine(Box((if let n = v { n } else { default })).Value == 7)
Console.WriteLine(take(({
    let n = 7
    if c { n } else { (default) }
})) == 7)
`, "ExpandedBranchyDefaults", true)
        IlVerifier.Verify(program)
        Assert.Equal(
            Encoding.UTF8.GetBytes(string.Concat(System.Linq.Enumerable.Repeat("True" + Environment.NewLine, 8))),
            fixture.RunBytes(program)
        )
    }

    @Fact
    func ConstructorExtensionAndDelegatePackBareDefault() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
class Container {
    var Passed bool
    init(xs ...int32?) { Passed = xs.Length == 1 && xs[0] == nil }
}
func (r int32) Check(xs ...int32?) bool -> xs.Length == 1 && xs[0] == nil
delegate Check(xs ...int32?) bool;
let check Check = (xs) -> xs.Length == 1 && xs[0] == nil
Console.WriteLine(Container(default).Passed && (0).Check(default) && check(default))
`, "VariadicDefaultInvocationKinds", true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("True" + Environment.NewLine), fixture.RunBytes(program))
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ExpandedDefaultsHaveTheElementStorageType(mode MetadataModelMode) {
        using let modeOverride = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Collections.Generic
import System.Linq

enum Choice { Zero, One }
struct Point { var X int32 }
func A(xs ...int32?) bool -> xs.Length == 5 && xs[0] == nil && xs[1] == nil && xs[2] == 3 && xs[3] == 0 && xs[4] == nil
func E(xs ...Choice?) bool -> xs.Length == 1 && xs[0] == nil
func S(xs ...Point?) bool -> xs.Length == 1 && xs[0] == nil
func T(xs ...(int32, int32)?) bool -> xs.Length == 1 && xs[0] == nil
func Z[X](xs ...X) X -> xs[0]
func R(xs ...string?) bool -> xs.Length == 1 && xs[0] == nil
func L(xs ...List[int32?]) bool -> xs.Count == 1 && xs[0] == nil
func P(xs ...Span[int32?]) bool -> xs.Length == 1 && xs[0] == nil
func Q(xs ...ReadOnlySpan[int32?]) bool -> xs.Length == 1 && xs[0] == nil
func I(xs ...IEnumerable[int32?]) bool -> xs.Single() == nil

var c = true
Console.WriteLine(A(default, nil, 3, default(int32), c ? default : nil))
Console.WriteLine(E(default) && S(default) && T(default) && R(default))
Console.WriteLine(L(default) && P(default) && Q(default) && I(default))
Console.WriteLine(Z[int32](default) == 0 && Z[int32?](default) == nil)
`, "VariadicDefaultStorage", true)
        IlVerifier.Verify(program)
        Assert.Equal(
            Encoding.UTF8.GetBytes("True\nTrue\nTrue\nTrue\n".ReplaceLineEndings(Environment.NewLine)),
            fixture.RunBytes(program)
        )
    }
}
