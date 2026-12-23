// <copyright file="Issue6242ConditionalLoopNarrowingTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Tests
import System
import System.Text
import Xunit

/// Issue #6242: omitted `@Conditional` calls inside loop regions must not
/// conservatively destroy loop narrowing, while active calls still do.
class Issue6242ConditionalLoopNarrowingTests {
    @Fact
    func Driver_OmittedConditionalCallInWhileLoop_PreservesLoopNarrowing_AndActiveCallRejects() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
import System.Diagnostics
@Conditional("A")
func Keep(value string?) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    var once = true
    while once {
        Keep((s = nil))
        Console.Write(s.Length)
        once = false
    }
    return s.Length
}
Console.Write(Read("xy"))`
        let program = fixture.Compile(source, "ConditionalLoopWhileAbsent6242", executable: true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("22"), fixture.RunBytes(program))

        let (code, output) = fixture.TryCompile(
            source,
            "ConditionalLoopWhilePresent6242",
            executable: true,
            "/define:A"
        )
        Assert.NotEqual(0, code)
        Assert.Contains("GS0158", output)
    }

    @Fact
    func Driver_OmittedConditionalCall_ScopedUndefineAndDefine_InLoop() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let undefineSource = `import System
import System.Diagnostics
@Conditional("A")
func Keep(value string?) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    var once = true
    while once {
        @UndefineSymbol("A")
        {
            Keep((s = nil))
        }
        Console.Write(s.Length)
        once = false
    }
    return s.Length
}
Console.Write(Read("xy"))`
        let program = fixture.Compile(undefineSource, "ConditionalLoopScopedUndef6242", executable: true, "/define:A")
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("22"), fixture.RunBytes(program))

        let defineSource = `import System
import System.Diagnostics
@Conditional("A")
func Keep(value string?) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    var once = true
    while once {
        @DefineSymbol("A")
        {
            Keep((s = nil))
        }
        Console.Write(s.Length)
        once = false
    }
    return s.Length
}
Console.Write(Read("xy"))`
        let (code, output) = fixture.TryCompile(defineSource, "ConditionalLoopScopedDef6242", executable: true)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0158", output)
    }

    @Theory
    @InlineData(
        "forBody",
        "for var i = 0; i < 1; i++ {\n        Keep((s = nil))\n        Console.Write(s.Length)\n    }",
        10,
        12
    )
    @InlineData(
        "forPost",
        "var i = 0\n    for ; i < 1; Keep((s = nil)) {\n        Console.Write(s.Length)\n        i = 1\n    }",
        10,
        13
    )
    @InlineData(
        "doWhile",
        "var once = false\n    do {\n        Keep((s = nil))\n        Console.Write(s.Length)\n    } while once",
        11,
        13
    )
    @InlineData(
        "forRange",
        "for _ in []int32{1} {\n        Keep((s = nil))\n        Console.Write(s.Length)\n    }",
        10,
        12
    )
    func Driver_OmittedConditionalCall_AcrossIsolatedLoopForms(
        formName string,
        loopBody string,
        insideReadLine int32,
        afterReadLine int32
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
import System.Diagnostics
@Conditional("A")
func Keep(value string?) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    ` + loopBody + `
    return s.Length
}
Console.Write(Read("xy"))`
        let program = fixture.Compile(source, "ConditionalLoop_" + formName + "_Absent6242", executable: true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("22"), fixture.RunBytes(program))

        let (code, output) = fixture.TryCompile(
            source,
            "ConditionalLoop_" + formName + "_Present6242",
            executable: true,
            "/define:A"
        )
        Assert.NotEqual(0, code)
        Assert.Contains("(" + insideReadLine.ToString() + ",", output)
        Assert.Contains("(" + afterReadLine.ToString() + ",", output)
        Assert.Contains("GS0158", output)
    }

    @Theory
    @InlineData("static", "Probe.StaticKeep((s = nil))")
    @InlineData("instance", "inst.InstanceKeep((s = nil))")
    @InlineData("extension", "(s = nil).ExtKeep()")
    func Driver_OmittedImportedConditionalCallInLoop_IsolatedRoutes_PreserveAndRejectAtExactLocations(
        routeName string,
        callStatement string
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
using System.Diagnostics;
namespace ConditionalLoop6242 {
    public static class Probe {
        [Conditional("EXT_6242")]
        public static void StaticKeep(string? value) {}
    }
    public sealed class InstanceProbe {
        [Conditional("EXT_6242")]
        public void InstanceKeep(string? value) {}
    }
    public static class Extensions {
        [Conditional("EXT_6242")]
        public static void ExtKeep(this string? value) {}
    }
}`, "ConditionalLoopLib_" + routeName + "_6242")
        let source = `import System
import ConditionalLoop6242
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    let inst = InstanceProbe()
    var once = true
    while once {
        ` + callStatement + `
        Console.Write(s.Length)
        once = false
    }
    return s.Length
}
Console.Write(Read("xy"))`
        let program = fixture.Compile(
            source,
            "ConditionalLoopImported_" + routeName + "_Absent6242",
            executable: true,
            "/r:" + library
        )
        IlVerifier.Verify(program, []string{library})
        Assert.Equal(Encoding.UTF8.GetBytes("22"), fixture.RunBytes(program))

        let (code, output) = fixture.TryCompile(
            source,
            "ConditionalLoopImported_" + routeName + "_Present6242",
            executable: true,
            "/r:" + library,
            "/define:EXT_6242"
        )
        Assert.NotEqual(0, code)
        Assert.Contains("(10,", output)
        Assert.Contains("(13,", output)
        Assert.Contains("GS0158", output)
    }

    @Fact
    func Driver_ShadowedLocalCallable_NamedLikeConditional_StillRejectsWithGS0158() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
import System.Diagnostics
@Conditional("A")
func Keep(value string?) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    let Keep = (v string?) -> {}
    var once = true
    while once {
        Keep((s = nil))
        Console.Write(s.Length)
        once = false
    }
    return s.Length
}
Console.Write(Read("xy"))`
        let (code, output) = fixture.TryCompile(source, "ConditionalLoopShadowed6242", executable: true)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0158", output)
    }

    @Fact
    func Driver_ShadowedCallableRoot_MultiIterationLoop_StillRejectsWithGS0158() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
import System.Diagnostics
class OmittedProbe {
    @Conditional("A")
    func Keep(value string?) {}
}
class ActiveProbe {
    func Keep(value string?) {}
}
func Make() OmittedProbe -> OmittedProbe()
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    let Make = () -> ActiveProbe()
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        Make().Keep((s = nil))
    }
    return 0
}
Console.Write(Read("xy"))`
        let (code, output) = fixture.TryCompile(source, "ConditionalLoopShadowedRoot6242", executable: true)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0158", output)
    }

    @Fact
    func Driver_LoopLocalReceiverTypeTest_WithActiveInstanceMethod_StillRejectsWithGS0158() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
import System.Diagnostics
class ActiveProbe {
    func Keep(value string?) {}
}
@Conditional("A")
func (self object) Keep(value string?) {}
func Read(probe object, input string?) int32 {
    var s = input
    if s == nil { return 0 }
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        if probe is ActiveProbe {
            probe.Keep((s = nil))
        }
    }
    return 0
}
Console.Write(Read(ActiveProbe(), "xy"))`
        let (code, output) = fixture.TryCompile(source, "ConditionalLoopTypeTest6242", executable: true)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0158", output)
    }

    @Fact
    func Driver_DefaultInterfaceMethod_WithOmittedExtension_StillRejectsWithGS0158() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
import System.Diagnostics
interface IActiveKeep {
    func Keep(value string?) {}
}
class Impl : IActiveKeep {}
@Conditional("A")
func (self Impl) Keep(value string?) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    let c = Impl()
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        c.Keep((s = nil))
    }
    return 0
}
Console.Write(Read("xy"))`
        let (code, output) = fixture.TryCompile(source, "ConditionalLoopDefaultIface6242", executable: true)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0158", output)
    }

    @Fact
    func Driver_ConstrainedTypeParameter_WithActiveConstraintMethod_StillRejectsWithGS0158() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
import System.Diagnostics
interface IActiveKeep {
    func Keep(value string?)
}
class Impl : IActiveKeep {
    func Keep(value string?) {}
}
@Conditional("A")
func (self object) Keep(value string?) {}
func Read[T IActiveKeep](x T, input string?) int32 {
    var s = input
    if s == nil { return 0 }
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        x.Keep((s = nil))
    }
    return 0
}
Console.Write(Read(Impl(), "xy"))`
        let (code, output) = fixture.TryCompile(source, "ConditionalLoopConstraint6242", executable: true)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0158", output)
    }

    @Fact
    func Driver_OverloadedConditionalAndActiveMethods_FiltersInapplicableOverloads() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
using System.Diagnostics;
namespace ConditionalOverload6242 {
    public static class Probe {
        [Conditional("EXT_6242")]
        public static void Keep(string? value) {}
        public static void Keep(int value) {}
    }
}`, "ConditionalOverloadLib6242")
        let source = `import System
import System.Diagnostics
import ConditionalOverload6242
@Conditional("A")
func Keep(value string?) {}
func Keep(value int32) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    var once = true
    while once {
        Keep((s = nil))
        Probe.Keep((s = nil))
        Console.Write(s.Length)
        once = false
    }
    return s.Length
}
Console.Write(Read("xy"))`
        let program = fixture.Compile(source, "ConditionalLoopOverloadAbsent6242", executable: true, "/r:" + library)
        IlVerifier.Verify(program, []string{library})
        Assert.Equal(Encoding.UTF8.GetBytes("22"), fixture.RunBytes(program))

        let (codeSource, outputSource) = fixture.TryCompile(
            source,
            "ConditionalLoopOverloadSourcePresent6242",
            executable: true,
            "/r:" + library,
            "/define:A"
        )
        Assert.NotEqual(0, codeSource)
        Assert.Contains("GS0158", outputSource)

        let (codeImported, outputImported) = fixture.TryCompile(
            source,
            "ConditionalLoopOverloadImportedPresent6242",
            executable: true,
            "/r:" + library,
            "/define:EXT_6242"
        )
        Assert.NotEqual(0, codeImported)
        Assert.Contains("GS0158", outputImported)
    }

    @Fact
    func Driver_NestedLoopUnderEnclosingReceiverTypeTest_StillRejectsWithGS0158() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
import System.Diagnostics
class ActiveProbe {
    func Keep(value string?) {}
}
@Conditional("A")
func (self object) Keep(value string?) {}
func Read(probe object, input string?) int32 {
    var s = input
    if s == nil { return 0 }
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        if probe is ActiveProbe {
            var once = true
            while once {
                probe.Keep((s = nil))
                once = false
            }
        }
    }
    return 0
}
Console.Write(Read(ActiveProbe(), "xy"))`
        let (code, output) = fixture.TryCompile(source, "ConditionalLoopNestedTypeTest6242", executable: true)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0158", output)
    }

    @Fact
    func Driver_BodyLocalShadowedAndSmartCastArgument_OverloadSelection_StillRejectsWithGS0158() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let shadowedSource = `import System
import System.Diagnostics
@Conditional("A")
func Keep(tag string, value string?) {}
func Keep(tag int32, value string?) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    let tag = "x"
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        let tag = 1
        Keep(tag, (s = nil))
    }
    return 0
}
Console.Write(Read("xy"))`
        let (codeShadow, outputShadow) = fixture.TryCompile(
            shadowedSource,
            "ConditionalLoopShadowedArg6242",
            executable: true
        )
        Assert.NotEqual(0, codeShadow)
        Assert.Contains("GS0158", outputShadow)

        let smartCastSource = `import System
import System.Diagnostics
@Conditional("A")
func Keep(tag object, value string?) {}
func Keep(tag int32, value string?) {}
func Read(tag object, input string?) int32 {
    var s = input
    if s == nil { return 0 }
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        if tag is int32 {
            Keep(tag, (s = nil))
        }
    }
    return 0
}
Console.Write(Read(1, "xy"))`
        let (codeSmart, outputSmart) = fixture.TryCompile(
            smartCastSource,
            "ConditionalLoopSmartCastArg6242",
            executable: true
        )
        Assert.NotEqual(0, codeSmart)
        Assert.Contains("GS0158", outputSmart)
    }

    @Fact
    func Driver_ConstantNarrowingOverloads_PreservesActiveRejection_AndAllowsOmittedByteOverload() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let activeSource = `import System
import System.Diagnostics
class Probe {
    func Keep(value string?, b uint8) {}
}
@Conditional("A")
func (self Probe) Keep(value string?, b object) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    let probe = Probe()
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        probe.Keep((s = nil), 1)
    }
    return 0
}
Console.Write(Read("xy"))`
        let (codeActive, outputActive) = fixture.TryCompile(
            activeSource,
            "ConditionalLoopConstNarrowActive6242",
            executable: true
        )
        Assert.NotEqual(0, codeActive)
        Assert.Contains("GS0158", outputActive)

        let omittedSource = `import System
import System.Diagnostics
@Conditional("A")
func Keep(value string?, b uint8) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    var once = true
    while once {
        Keep((s = nil), 1)
        Console.Write(s.Length)
        once = false
    }
    return s.Length
}
Console.Write(Read("xy"))`
        let program = fixture.Compile(omittedSource, "ConditionalLoopConstNarrowOmitted6242", executable: true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("22"), fixture.RunBytes(program))
    }

    @Fact
    func Driver_AssignmentResultTypeAndBetterOverload_AllowsOmittedStringOverload_OverObjectOverload() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
using System.Diagnostics;
namespace ConditionalBetterOverload6242 {
    public static class Probe {
        [Conditional("EXT_6242")]
        public static void Keep(string? value) {}
        public static void Keep(object? value) {}
        [Conditional("EXT_6242")]
        public static void KeepGeneric<T>(string? value) {}
        public static void KeepGeneric(string? value) {}
    }
}`, "ConditionalBetterOverloadLib6242")
        let source = `import System
import System.Diagnostics
import ConditionalBetterOverload6242
@Conditional("A")
func Keep(value string?) {}
func Keep(value object?) {}
@Conditional("A")
func KeepGeneric[T](value string?) {}
func KeepGeneric(value string?) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    var once = true
    while once {
        Keep((s = nil))
        Probe.Keep((s = nil))
        KeepGeneric[int32]((s = nil))
        Probe.KeepGeneric[int32]((s = nil))
        Console.Write(s.Length)
        once = false
    }
    return s.Length
}
Console.Write(Read("xy"))`
        let program = fixture.Compile(
            source,
            "ConditionalLoopBetterOverloadAbsent6242",
            executable: true,
            "/r:" + library
        )
        IlVerifier.Verify(program, []string{library})
        Assert.Equal(Encoding.UTF8.GetBytes("22"), fixture.RunBytes(program))

        let (codeSource, outputSource) = fixture.TryCompile(
            source,
            "ConditionalLoopBetterOverloadSourcePresent6242",
            executable: true,
            "/r:" + library,
            "/define:A"
        )
        Assert.NotEqual(0, codeSource)
        Assert.Contains("GS0158", outputSource)

        let (codeImported, outputImported) = fixture.TryCompile(
            source,
            "ConditionalLoopBetterOverloadImportedPresent6242",
            executable: true,
            "/r:" + library,
            "/define:EXT_6242"
        )
        Assert.NotEqual(0, codeImported)
        Assert.Contains("GS0158", outputImported)
    }

    @Fact
    func Driver_PrecedingAssignmentAndNullCoalescingArg_StillRejectsWithGS0158() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let priorStmtSource = `import System
import System.Diagnostics
@Conditional("A")
func Keep(tag object?, value string?) {}
func Keep(tag string, value string?) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    var tag string? = nil
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        tag = "x"
        Keep(tag, (s = nil))
    }
    return 0
}
Console.Write(Read("xy"))`
        let (codePrior, outputPrior) = fixture.TryCompile(
            priorStmtSource,
            "ConditionalLoopPriorAssign6242",
            executable: true
        )
        Assert.NotEqual(0, codePrior)
        Assert.Contains("GS0158", outputPrior)

        let priorArgSource = `import System
import System.Diagnostics
@Conditional("A")
func Keep(first string, tag object?, value string?) {}
func Keep(first string, tag string, value string?) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    var tag string? = nil
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        Keep(tag ??= "x", tag, (s = nil))
    }
    return 0
}
Console.Write(Read("xy"))`
        let (codeArg, outputArg) = fixture.TryCompile(
            priorArgSource,
            "ConditionalLoopPriorArgAssign6242",
            executable: true
        )
        Assert.NotEqual(0, codeArg)
        Assert.Contains("GS0158", outputArg)
    }

    @Fact
    func Driver_PrivateInterfaceHelper_WithOmittedExtension_StillRejectsWithGS0158() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
import System.Diagnostics
interface IHelper {
    private func Keep(value string?) {}
    func Read(input string?) int32 {
        var s = input
        if s == nil { return 0 }
        for var i = 0; i < 2; i++ {
            Console.Write(s.Length)
            this.Keep((s = nil))
        }
        return 0
    }
}
@Conditional("A")
func (self IHelper) Keep(value string?) {}
class Impl : IHelper {}
Console.Write(Impl().Read("xy"))`
        let (code, output) = fixture.TryCompile(source, "ConditionalLoopPrivateIfaceHelper6242", executable: true)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0158", output)
    }

    @Fact
    func Driver_ReceiverChainWrite_MatchesActualBindingElision_AndRejectsWhenSymbolDefined() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
import System.Diagnostics
@Conditional("A")
func (self string?) Keep(tag object?, value string?) {}
func (self string?) Keep(tag string, value string?) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    var tag string? = nil
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        (tag = "x").Keep(tag, (s = nil))
    }
    return 0
}
Console.Write(Read("xy"))`
        let program = fixture.Compile(source, "ConditionalLoopRecvWriteAbsent6242", executable: true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("220"), fixture.RunBytes(program))

        let (codePresent, outputPresent) = fixture.TryCompile(
            source,
            "ConditionalLoopRecvWritePresent6242",
            executable: true,
            "/define:A"
        )
        Assert.NotEqual(0, codePresent)
        Assert.Contains("GS0158", outputPresent)
    }

    @Fact
    func Driver_ConstructedImportedGenericReceiver_WithSourceTypeArg_StillRejectsActiveInstanceMethod() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
using System.Diagnostics;
namespace ConditionalGenericBox6242 {
    public sealed class Box<T> {
        public void Keep(T value) {}
    }
}`, "ConditionalGenericBoxLib6242")
        let source = `import System
import System.Diagnostics
import ConditionalGenericBox6242
class Payload {
    var Value int32 = 1
}
@Conditional("A")
func (self object) Keep(value Payload?) {}
func Read(input Payload?) int32 {
    var p = input
    if p == nil { return 0 }
    let box = Box[Payload?]()
    for var i = 0; i < 2; i++ {
        Console.Write(p.Value)
        box.Keep((p = nil))
    }
    return 0
}
Console.Write(Read(Payload()))`
        let (code, output) = fixture.TryCompile(
            source,
            "ConditionalLoopGenericBox6242",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.Contains("GS0158", output)
    }

    /// Roslyn picks `Keep(Derived)`: `Derived` is the better conversion target, even through a
    /// user-defined conversion (#6676). The omitted call skips its arguments; when the symbol is
    /// defined, the active call's `s = nil` reaches the loop back edge.
    @Fact
    func Driver_UserDefinedConversionOverload_RanksByBetterConversionTarget() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
using System.Diagnostics;
namespace ConditionalConvRank6242 {
    public class Base {}
    public class Derived : Base {}
    public class Source : Base {
        public static implicit operator Derived(Source s) => new Derived();
    }
    public static class Probe {
        [Conditional("EXT_6242")]
        public static void Keep(Derived d, string? value) {}
        public static void Keep(Base b, string? value) {}
    }
}`, "ConditionalConvRankLib6242")
        let source = `import System
import ConditionalConvRank6242
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    let x = Source()
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        Probe.Keep(x, (s = nil))
    }
    return 0
}
Console.Write(Read("xy"))`
        let (code, output) = fixture.TryCompile(
            source,
            "ConditionalLoopConvRank6242",
            executable: true,
            "/r:" + library
        )
        Assert.True(code == 0, output)
        let (codePresent, outputPresent) = fixture.TryCompile(
            source,
            "ConditionalLoopConvRankActive6242",
            executable: true,
            "/r:" + library,
            "/define:EXT_6242"
        )
        Assert.NotEqual(0, codePresent)
        Assert.Contains("GS0158", outputPresent)
    }

    @Fact
    func Driver_OmittedInstanceMethod_BeatsActiveExtension_AndExactInt32BeatsActiveByte() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
using System.Diagnostics;
namespace ConditionalExactRank6242 {
    public static class Probe {
        [Conditional("EXT_6242")]
        public static void Keep(string? value, int n) {}
        public static void Keep(string? value, byte n) {}
    }
}`, "ConditionalExactRankLib6242")
        let source = `import System
import System.Diagnostics
import ConditionalExactRank6242
class Holder {
    @Conditional("A")
    func Keep(value string?) {}
}
func (self Holder) Keep(value string?) {}
@Conditional("A")
func KeepNum(value string?, n int32) {}
func KeepNum(value string?, n uint8) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    let h = Holder()
    var once = true
    while once {
        h.Keep((s = nil))
        KeepNum((s = nil), 1)
        Probe.Keep((s = nil), 1)
        Console.Write(s.Length)
        once = false
    }
    return s.Length
}
Console.Write(Read("xy"))`
        let program = fixture.Compile(
            source,
            "ConditionalLoopExactAndInstAbsent6242",
            executable: true,
            "/r:" + library
        )
        IlVerifier.Verify(program, []string{library})
        Assert.Equal(Encoding.UTF8.GetBytes("22"), fixture.RunBytes(program))
    }

    @Fact
    func Driver_NullGuardNarrowingInLoop_RetainsActiveNonNullOverload_AndRejectsWithGS0158() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System
import System.Diagnostics
@Conditional("A")
func Keep(tag object?, value string?) {}
func Keep(tag string, value string?) {}
func Read(tag string?, input string?) int32 {
    var s = input
    if s == nil { return 0 }
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        if tag != nil {
            Keep(tag, (s = nil))
        }
    }
    return 0
}
Console.Write(Read("x", "xy"))`
        let (code, output) = fixture.TryCompile(source, "ConditionalLoopNullGuardArg6242", executable: true)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0158", output)
    }

    @Fact
    func Driver_InaccessiblePrivateConditionalOverload_DoesNotDominatePublicActiveOverload() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
using System.Diagnostics;
namespace ConditionalVisibility6242 {
    public sealed class Probe {
        [Conditional("EXT_6242")]
        private void Keep(string? a, string? b) {}
        public void Keep(object? a, string? b) {}
    }
}`, "ConditionalVisibilityLib6242")
        let source = `import System
import ConditionalVisibility6242
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    let p = Probe()
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        p.Keep("x", (s = nil))
    }
    return 0
}
Console.Write(Read("xy"))`
        let (code, output) = fixture.TryCompile(
            source,
            "ConditionalLoopVisibility6242",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.Contains("GS0158", output)
    }

    @Fact
    func Driver_NullableWrappingDoesNotDominateBoxing_StillRejectsWithGS0158() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
using System;
using System.Diagnostics;
namespace ConditionalBoxVsWrap6242 {
    public static class Probe {
        [Conditional("EXT_6242")]
        public static void Keep(DateTime? d, string? value) {}
        public static void Keep(object? d, string? value) {}
    }
}`, "ConditionalBoxVsWrapLib6242")
        let source = `import System
import ConditionalBoxVsWrap6242
func Read(stamp DateTime, input string?) int32 {
    var s = input
    if s == nil { return 0 }
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        Probe.Keep(stamp, (s = nil))
    }
    return 0
}
Console.Write(Read(DateTime.UnixEpoch, "xy"))`
        let (code, output) = fixture.TryCompile(
            source,
            "ConditionalLoopBoxVsWrap6242",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, code)
        Assert.Contains("GS0158", output)
    }

    @Fact
    func Driver_NamedArguments_AbstractExplicitInterface_AndNumericSignedRanking_PreserveNarrowing() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
using System.Diagnostics;
namespace ConditionalRound5Accept6242 {
    public interface IKeep {
        void Keep(string? value);
    }
    public sealed class Holder : IKeep {
        [Conditional("EXT_6242")]
        public void Keep(object? value) {}
        void IKeep.Keep(string? value) {}
    }
    public static class NumericProbe {
        [Conditional("EXT_6242")]
        public static void Keep(string? value, long n) {}
        public static void Keep(string? value, ulong n) {}
    }
}`, "ConditionalRound5AcceptLib6242")
        let source = `import System
import System.Diagnostics
import ConditionalRound5Accept6242
@Conditional("A")
func KeepNamed(value string?) {}
func KeepNamed(value int32) {}
@Conditional("A")
func KeepNum(value string?, n int64) {}
func KeepNum(value string?, n uint64) {}
func Read(n uint32, input string?) int32 {
    var s = input
    if s == nil { return 0 }
    let h = Holder()
    var once = true
    while once {
        KeepNamed(value: (s = nil))
        h.Keep((s = nil))
        KeepNum((s = nil), n)
        NumericProbe.Keep((s = nil), n)
        Console.Write(s.Length)
        once = false
    }
    return s.Length
}
Console.Write(Read(1, "xy"))`
        let program = fixture.Compile(source, "ConditionalLoopRound5Accept6242", executable: true, "/r:" + library)
        IlVerifier.Verify(program, []string{library})
        Assert.Equal(Encoding.UTF8.GetBytes("22"), fixture.RunBytes(program))
    }

    @Fact
    func Driver_InlineOutVarReceiver_LiteralReceiver_AndImportedReceiverMismatch_RejectWithGS0158() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let outVarSource = `import System
import System.Diagnostics
class Probe {
    @Conditional("A")
    func Keep(tag string, value string?) {}
    func Keep(tag int32, value string?) {}
}
func Make(out tag int32) Probe {
    tag = 1
    return Probe()
}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    let tag = "x"
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        Make(out var tag).Keep(tag, (s = nil))
    }
    return 0
}
Console.Write(Read("xy"))`
        let (codeOut, outputOut) = fixture.TryCompile(outVarSource, "ConditionalLoopOutVarRecv6242", executable: true)
        Assert.NotEqual(0, codeOut)
        Assert.Contains("GS0158", outputOut)

        let extLib = fixture.CompileCSharp(`#nullable enable
using System.Diagnostics;
namespace ConditionalExtRecv6242 {
    public static class Ext {
        [Conditional("EXT_6242")]
        public static void Keep(this int self, string? value) {}
        [Conditional("EXT_6242")]
        public static void Keep2(this int self, string? value, string tag) {}
        public static void Keep2(this string self, string? value, object tag) {}
    }
}`, "ConditionalExtRecvLib6242")
        let literalRecvSource = `import System
import ConditionalExtRecv6242
func (self string) Keep(value string?) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        "x".Keep((s = nil))
    }
    return 0
}
Console.Write(Read("xy"))`
        let (codeLit, outputLit) = fixture.TryCompile(
            literalRecvSource,
            "ConditionalLoopLitRecv6242",
            executable: true,
            "/r:" + extLib
        )
        Assert.NotEqual(0, codeLit)
        Assert.Contains("GS0158", outputLit)

        let mismatchRecvSource = `import System
import ConditionalExtRecv6242
func Read(r string, input string?) int32 {
    var s = input
    if s == nil { return 0 }
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        r.Keep2((s = nil), "x")
    }
    return 0
}
Console.Write(Read("a", "xy"))`
        let (codeMismatch, outputMismatch) = fixture.TryCompile(
            mismatchRecvSource,
            "ConditionalLoopMismatchRecv6242",
            executable: true,
            "/r:" + extLib
        )
        Assert.NotEqual(0, codeMismatch)
        Assert.Contains("GS0158", outputMismatch)
    }

    @Fact
    func Driver_NestedTypePrivateMethod_AllowNullInstance_AndStructuralProjection_RejectWithGS0158() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let nestedPrivateSource = `import System
import System.Diagnostics
class Outer {
    private func Keep(value string?) {}
    class Inner {
        func Read(o Outer, input string?) int32 {
            var s = input
            if s == nil { return 0 }
            for var i = 0; i < 2; i++ {
                Console.Write(s.Length)
                o.Keep((s = nil))
            }
            return 0
        }
    }
}
@Conditional("A")
func (self Outer) Keep(value string?) {}
Console.Write(Outer.Inner().Read(Outer(), "xy"))`
        let (codeNested, outputNested) = fixture.TryCompile(
            nestedPrivateSource,
            "ConditionalLoopNestedPriv6242",
            executable: true
        )
        Assert.NotEqual(0, codeNested)
        Assert.Contains("GS0158", outputNested)

        let allowNullSource = `import System
import System.Diagnostics
import System.Diagnostics.CodeAnalysis
class Holder {
    func Keep(@AllowNull value string) {}
}
@Conditional("A")
func (self Holder) Keep(value string?) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    let h = Holder()
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        h.Keep((s = nil))
    }
    return 0
}
Console.Write(Read("xy"))`
        let (codeAllowNull, outputAllowNull) = fixture.TryCompile(
            allowNullSource,
            "ConditionalLoopAllowNull6242",
            executable: true
        )
        Assert.NotEqual(0, codeAllowNull)
        Assert.Contains("GS0158", outputAllowNull)

        let structuralSource = `import System
import System.Diagnostics
import System.Text
class CapSource {
    var Capacity int32 = 1
    var Length int32 = 1
}
@Conditional("A")
func Keep(sb StringBuilder, value string?) {}
func Keep(obj object, value string?) {}
func Read(cap CapSource, input string?) int32 {
    var s = input
    if s == nil { return 0 }
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        Keep(cap, (s = nil))
    }
    return 0
}
Console.Write(Read(CapSource(), "xy"))`
        let (codeStruct, outputStruct) = fixture.TryCompile(
            structuralSource,
            "ConditionalLoopStructural6242",
            executable: true
        )
        Assert.NotEqual(0, codeStruct)
        Assert.Contains("GS0158", outputStruct)
    }

    @Fact
    func Driver_ExtensionOverloadRanking_IncludesReceiverType_ForSourceAndImported() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
using System.Diagnostics;
namespace ConditionalExtRank6242 {
    public static class Ext {
        [Conditional("EXT_6242")]
        public static void KeepImp(this string self, string? value) {}
        public static void KeepImp(this object self, string? value) {}
    }
}`, "ConditionalExtRankLib6242")
        let source = `import System
import System.Diagnostics
import ConditionalExtRank6242
@Conditional("A")
func (self string) KeepSrc(value string?) {}
func (self object) KeepSrc(value string?) {}
func Read(r string, input string?) int32 {
    var s = input
    if s == nil { return 0 }
    var once = true
    while once {
        r.KeepSrc((s = nil))
        r.KeepImp((s = nil))
        Console.Write(s.Length)
        once = false
    }
    return s.Length
}
Console.Write(Read("a", "xy"))`
        let program = fixture.Compile(source, "ConditionalLoopExtRankAbsent6242", executable: true, "/r:" + library)
        IlVerifier.Verify(program, []string{library})
        Assert.Equal(Encoding.UTF8.GetBytes("22"), fixture.RunBytes(program))
    }

    @Fact
    func Driver_SourceExtensionBeatsInheritedClrBase_AndReceiverNullabilityPreserved_RejectWithGS0158() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let baseLib = fixture.CompileCSharp(`#nullable enable
using System.Diagnostics;
namespace ConditionalBase6242 {
    public class Base {
        [Conditional("EXT_6242")]
        public void Keep(string? value) {}
    }
    public static class NullableExt {
        [Conditional("EXT_6242")]
        public static void GetValueOrDefault(this int self, int fallback) {}
    }
}`, "ConditionalBaseLib6242")
        let sourceExtOverBase = `import System
import ConditionalBase6242
class Probe : Base {}
func (self Probe) Keep(value string?) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    let p = Probe()
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        p.Keep((s = nil))
    }
    return 0
}
Console.Write(Read("xy"))`
        let (codeBase, outputBase) = fixture.TryCompile(
            sourceExtOverBase,
            "ConditionalLoopSrcExtOverBase6242",
            executable: true,
            "/r:" + baseLib
        )
        Assert.NotEqual(0, codeBase)
        Assert.Contains("GS0158", outputBase)

        let nullableRefRecv = `import System
import System.Diagnostics
@Conditional("A")
func (self string) Keep(value string?) {}
func (self object?) Keep(value string?) {}
func Read(r string?, input string?) int32 {
    var s = input
    if s == nil { return 0 }
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        r.Keep((s = nil))
    }
    return 0
}
Console.Write(Read(nil, "xy"))`
        let (codeNullRef, outputNullRef) = fixture.TryCompile(
            nullableRefRecv,
            "ConditionalLoopNullRefRecv6242",
            executable: true
        )
        Assert.NotEqual(0, codeNullRef)
        Assert.Contains("GS0158", outputNullRef)

        let nullableValRecv = `import System
import ConditionalBase6242
func Read(n int32?, input string?) int32 {
    var s = input
    if s == nil { return 0 }
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        let _ = n.GetValueOrDefault({ s = nil; 1 })
    }
    return 0
}
Console.Write(Read(nil, "xy"))`
        let (codeNullVal, outputNullVal) = fixture.TryCompile(
            nullableValRecv,
            "ConditionalLoopNullValRecv6242",
            executable: true,
            "/r:" + baseLib
        )
        Assert.NotEqual(0, codeNullVal)
        Assert.Contains("GS0158", outputNullVal)
    }

    @Fact
    func Driver_InheritedObjectEnum_AndFunctionTypeInvoke_RejectWithGS0158() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let extLib = fixture.CompileCSharp(`#nullable enable
using System.Diagnostics;
namespace ConditionalFallback6242 {
    public static class Ext {
        [Conditional("EXT_6242")]
        public static void GetHashCode(this object self) {}
        [Conditional("EXT_6242")]
        public static void Invoke(this object self, object? value) {}
    }
}`, "ConditionalFallbackLib6242")
        let classObjSource = `import System
import ConditionalFallback6242
class Item {}
func Make(x string?) Item -> Item()
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        let _ = Make((s = nil)).GetHashCode()
    }
    return 0
}
Console.Write(Read("xy"))`
        let (codeClass, outputClass) = fixture.TryCompile(
            classObjSource,
            "ConditionalLoopClassObj6242",
            executable: true,
            "/r:" + extLib
        )
        Assert.NotEqual(0, codeClass)
        Assert.Contains("GS0158", outputClass)

        let enumSource = `import System
import ConditionalFallback6242
enum Color { Red }
func Make(x string?) Color -> Color.Red
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        let _ = Make((s = nil)).GetHashCode()
    }
    return 0
}
Console.Write(Read("xy"))`
        let (codeEnum, outputEnum) = fixture.TryCompile(
            enumSource,
            "ConditionalLoopEnumObj6242",
            executable: true,
            "/r:" + extLib
        )
        Assert.NotEqual(0, codeEnum)
        Assert.Contains("GS0158", outputEnum)

        let fnInvokeSource = `import System
import ConditionalFallback6242
class Payload {
    var Value int32 = 1
}
func Read(f (Payload?) -> void, input Payload?) int32 {
    var p = input
    if p == nil { return 0 }
    for var i = 0; i < 2; i++ {
        Console.Write(p.Value)
        f.Invoke((p = nil))
    }
    return 0
}
Console.Write(Read((x Payload?) -> {}, Payload()))`
        let (codeFn, outputFn) = fixture.TryCompile(
            fnInvokeSource,
            "ConditionalLoopFnInvoke6242",
            executable: true,
            "/r:" + extLib
        )
        Assert.NotEqual(0, codeFn)
        Assert.Contains("GS0158", outputFn)
    }

    @Fact
    func Driver_SiblingMemberBeatsPackageFunction_AndSourceExtBeatsImportedExt_PreserveNarrowing() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
namespace ConditionalImpExtCollision6242 {
    public static class Ext {
        public static void Keep(this string self, string? value) {}
    }
}`, "ConditionalImpExtCollisionLib6242")
        let source = `import System
import System.Diagnostics
import ConditionalImpExtCollision6242
func Keep(value string?) {}
@Conditional("A")
func (self string) Keep(value string?) {}
shared class Demo {
    @Conditional("A")
    func Keep(value string?) {}
    func Read(r string, input string?) int32 {
        var s = input
        if s == nil { return 0 }
        var once = true
        while once {
            Keep((s = nil))
            r.Keep((s = nil))
            Console.Write(s.Length)
            once = false
        }
        return s.Length
    }
}
Console.Write(Demo.Read("a", "xy"))`
        let program = fixture.Compile(source, "ConditionalLoopPrecedenceAbsent6242", executable: true, "/r:" + library)
        IlVerifier.Verify(program, []string{library})
        Assert.Equal(Encoding.UTF8.GetBytes("22"), fixture.RunBytes(program))
    }

    @Fact
    func Driver_ExplicitInterfaceSource_DerivedHiding_AndVariadicOverloads_PreserveNarrowing() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
using System.Diagnostics;
namespace ConditionalVariadic6242 {
    public static class Probe {
        [Conditional("EXT_6242")]
        public static void Keep(string? value) {}
        public static void Keep(params int[] values) {}
    }
}`, "ConditionalVariadicLib6242")
        let source = `import System
import System.Diagnostics
import ConditionalVariadic6242
interface IKeep {
    func Keep(value string?);
}
class Holder : IKeep {
    @Conditional("A")
    func Keep(value object?) {}
    func (IKeep) Keep(value string?) {}
}
open class Base {
    func Keep(value string?) {}
}
class Derived : Base {
    @Conditional("A")
    func Keep(value string?) {}
}
@Conditional("A")
func KeepVar(value string?) {}
func KeepVar(values ...int32) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    let h = Holder()
    let d = Derived()
    var once = true
    while once {
        h.Keep((s = nil))
        d.Keep((s = nil))
        KeepVar((s = nil))
        Probe.Keep((s = nil))
        Console.Write(s.Length)
        once = false
    }
    return s.Length
}
Console.Write(Read("xy"))`
        let program = fixture.Compile(
            source,
            "ConditionalLoopExplicitHidingVariadic6242",
            executable: true,
            "/r:" + library
        )
        IlVerifier.Verify(program, []string{library})
        Assert.Equal(Encoding.UTF8.GetBytes("22"), fixture.RunBytes(program))
    }

    @Fact
    func Driver_GenericConstraintFailureFallback_AndUnfilledRequiredParam_RejectWithGS0158() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
using System.Diagnostics;
namespace ConditionalConstraintFallback6242 {
    public sealed class Probe {
        [Conditional("EXT_6242")]
        public void Keep<T>(T value) where T : struct {}
        [Conditional("EXT_6242")]
        public void KeepReq(int required, string? value = null) {}
    }
}`, "ConditionalConstraintFallbackLib6242")
        let constraintSource = `import System
import ConditionalConstraintFallback6242
func (self Probe) Keep(value string?) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    let p = Probe()
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        p.Keep((s = nil))
    }
    return 0
}
Console.Write(Read("xy"))`
        let (codeConstraint, outputConstraint) = fixture.TryCompile(
            constraintSource,
            "ConditionalLoopConstraintFallback6242",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, codeConstraint)
        Assert.Contains("GS0158", outputConstraint)

        let unfilledSource = `import System
import ConditionalConstraintFallback6242
func (self Probe) KeepReq(value string?) {}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    let p = Probe()
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        p.KeepReq(value: (s = nil))
    }
    return 0
}
Console.Write(Read("xy"))`
        let (codeUnfilled, outputUnfilled) = fixture.TryCompile(
            unfilledSource,
            "ConditionalLoopUnfilledReq6242",
            executable: true,
            "/r:" + library
        )
        Assert.NotEqual(0, codeUnfilled)
        Assert.Contains("GS0158", outputUnfilled)
    }

    @Fact
    func Driver_SelectiveInvalidation_MemberNilGuard_AndLabeledBlockArgument_HandledSoundly() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let selectiveSource = `import System
import System.Diagnostics
@Conditional("A")
func Keep(a string, b string, value string?) {}
@Conditional("A")
func Keep(a object, b object, value string?) {}
func Keep(a object, b string, value string?) {}
func Read(xIn object, yIn object, input string?) int32 {
    var x = xIn
    var y = yIn
    var s = input
    if x is not string || y is not string || s == nil { return 0 }
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        Keep(x, y, (s = nil))
        x = Object()
    }
    return 0
}
Console.Write(Read("a", "b", "xy"))`
        let (codeSel, outputSel) = fixture.TryCompile(
            selectiveSource,
            "ConditionalLoopSelectiveInvalid6242",
            executable: true
        )
        Assert.NotEqual(0, codeSel)
        Assert.Contains("GS0158", outputSel)

        let memberNilSource = `import System
import System.Diagnostics
class Holder(Tag string?) {}
@Conditional("A")
func Keep(tag object?, value string?) {}
func Keep(tag string, value string?) {}
func Read(holder Holder, input string?) int32 {
    var s = input
    if s == nil { return 0 }
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        if holder.Tag != nil {
            Keep(holder.Tag, (s = nil))
        }
    }
    return 0
}
Console.Write(Read(Holder("x"), "xy"))`
        let (codeMemberNil, outputMemberNil) = fixture.TryCompile(
            memberNilSource,
            "ConditionalLoopMemberNilGuard6242",
            executable: true
        )
        Assert.NotEqual(0, codeMemberNil)
        Assert.Contains("GS0158", outputMemberNil)

        let labeledArgSource = `import System
func Use(value int32) {
    Console.Write(value)
}
func Read(input string?) int32 {
    var s = input
    if s == nil { return 0 }
    var once = true
    while once {
        Use({
            L: Console.Write(s.Length)
            1
        })
        once = false
    }
    return s.Length
}
Console.Write(Read("xy"))`
        let program = fixture.Compile(labeledArgSource, "ConditionalLoopLabeledArg6242", executable: true)
        IlVerifier.Verify(program)
        Assert.Equal(Encoding.UTF8.GetBytes("212"), fixture.RunBytes(program))
    }

    @Fact
    func Driver_MultiPathSameRoot_ImplicitMember_AndPredicateContractGuard_RejectWithGS0158() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let multiPathSource = `import System
import System.Diagnostics
open class Base {}
class Derived : Base {
    var Tag object = "x"
}
@Conditional("A")
func Keep(h Derived, tag string, value string?) {}
@Conditional("A")
func Keep(h Base, tag object, value string?) {}
func Keep(h Derived, tag object, value string?) {}
func Touch(h Derived) { h.Tag = Object() }
func Read(holder Base, input string?) int32 {
    var s = input
    if holder is not Derived || holder.Tag is not string || s == nil { return 0 }
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        Keep(holder, holder.Tag, (s = nil))
        Touch(holder)
    }
    return 0
}
Console.Write(Read(Derived(), "xy"))`
        let (codeMulti, outputMulti) = fixture.TryCompile(
            multiPathSource,
            "ConditionalLoopMultiPathSameRoot6242",
            executable: true
        )
        Assert.NotEqual(0, codeMulti)
        Assert.Contains("GS0158", outputMulti)

        let implicitMemberSource = `import System
import System.Diagnostics
@Conditional("A")
func Keep(tag string, value string?) {}
func Keep(tag object, value string?) {}
class Owner {
    var Tag object = "x"
    func Reset() { Tag = Object() }
    func Read(input string?) int32 {
        var s = input
        if Tag is not string || s == nil { return 0 }
        for var i = 0; i < 2; i++ {
            Console.Write(s.Length)
            Keep(Tag, (s = nil))
            Reset()
        }
        return 0
    }
}
Console.Write(Owner().Read("xy"))`
        let (codeImplicit, outputImplicit) = fixture.TryCompile(
            implicitMemberSource,
            "ConditionalLoopImplicitMember6242",
            executable: true
        )
        Assert.NotEqual(0, codeImplicit)
        Assert.Contains("GS0158", outputImplicit)

        let predicateGuardSource = `import System
import System.Diagnostics
@Conditional("A")
func Keep(tag object?, value string?) {}
func Keep(tag string, value string?) {}
func Read(tag string?, input string?) int32 {
    var s = input
    if s == nil { return 0 }
    for var i = 0; i < 2; i++ {
        Console.Write(s.Length)
        if !string.IsNullOrEmpty(tag) {
            Keep(tag, (s = nil))
        }
    }
    return 0
}
Console.Write(Read("x", "xy"))`
        let (codePred, outputPred) = fixture.TryCompile(
            predicateGuardSource,
            "ConditionalLoopPredicateGuard6242",
            executable: true
        )
        Assert.NotEqual(0, codePred)
        Assert.Contains("GS0158", outputPred)
    }
}
