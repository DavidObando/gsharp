package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Text
import Xunit

class Issue7084VariadicDefaultEmitTests {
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
