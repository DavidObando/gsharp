// <copyright file="Issue6480CollectionInitializerEmitTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import GSharp.Core.Tests
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import Xunit
import Xunit.Sdk

/// Issue #6480: end-to-end compile, ILVerify, and execute coverage for:
/// 1. Child-first no-parentheses collection initializers (`Container{ Text{...} }`).
/// 2. Target-typed `if`/`else` (and `else if`, `?:`, `switch`) elements with
///    different branch types in collection initializers, plus accurate branch
///    mismatch diagnostics when no `Add` overload applies.
open class Issue6480CollectionInitializerEmitTests {
    @Fact
    func ImportedClr_ExactRepro1_IfElseElement_InColumnInitializer_CompilesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System

func A(flag bool) Blob {
    return Column{
        Gap: 4.0,
        if flag { Text{Content: "yes"} } else { Container{} },
    }
}

Console.WriteLine(A(true).Describe())
Console.WriteLine(A(false).Describe())`
        Assert.Equal(
            "Column(4)[Text(yes)]${Environment.NewLine}Column(4)[Container[]]${Environment.NewLine}",
            CompileAndRun(source, fixture.AssemblyPath)
        )
    }

    @Fact
    func ImportedClr_ExactRepro2_ChildFirstNoParens_CompilesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System

func B() Blob {
    return Container{ Text{Content: "child first"} }
}

func C() Blob {
    return Goo.Container{ Text{Content: "qualified"} }
}

func D() Blob {
    return Column{ Text{Content: "first"}, Gap: 2.0, Container{} }
}

Console.WriteLine(B().Describe())
Console.WriteLine(C().Describe())
Console.WriteLine(D().Describe())`
        Assert.Equal(
            "Container[Text(child first)]${Environment.NewLine}Container[Text(qualified)]${Environment.NewLine}Column(2)[Text(first),Container[]]${Environment.NewLine}",
            CompileAndRun(source, fixture.AssemblyPath)
        )
    }

    @Fact
    func ImportedClr_InterfaceTarget_OverloadedAdd_ElseIfTernarySwitch_CompilesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System
import System.Collections.Generic

func Pick(mode int32) OverloadedColumn {
    return OverloadedColumn{
        Tag: "ui",
        if mode == 0 { ImpA{TextA: "a"} } else if mode == 1 { ImpB{TextB: "b"} } else { ImpC{TextC: "c"} },
        mode == 0 ? ImpA{TextA: "t"} : ImpB{TextB: "f"},
        switch mode { case 0: ImpA{TextA: "s0"} default: ImpC{TextC: "sd"} },
    }
}

let list = List[IBlob]{
    if true { ImpA{TextA: "la"} } else { ImpB{TextB: "lb"} },
    if false { ImpA{TextA: "la"} } else { ImpB{TextB: "lb"} },
}
let objs = List[object]{
    if true { 1 } else { "two" },
    if false { 1 } else { "two" },
}

Console.WriteLine(Pick(0).Summary())
Console.WriteLine(Pick(1).Summary())
Console.WriteLine(Pick(2).Summary())
Console.WriteLine(list[0].Kind() + "," + list[1].Kind())
Console.WriteLine(objs[0].ToString() + "," + objs[1].ToString())`
        let expected = string.Join(
            Environment.NewLine,
            []string{"ui:A(a),A(t),A(s0)", "ui:B(b),B(f),C(sd)", "ui:C(c),B(f),C(sd)", "A(la),B(lb)", "1,two"}
        ) +
            Environment.NewLine
        Assert.Equal(expected, CompileAndRun(source, fixture.AssemblyPath))
    }

    @Fact
    func SourceTypes_ChildFirstAndOverloadedInterfaceAdd_CompilesAndRuns() {
        let source = `package App
import System
import System.Collections.Generic

interface IItem {
    func Render() string;
}

class TextItem : IItem {
    var Content string = ""
    func Render() string { return "T:" + Content }
}

class BoxItem : IItem {
    var Children List[IItem] = List[IItem]()
    func Add(item IItem) { Children.Add(item) }
    func Add(raw string) { Children.Add(TextItem{Content: raw}) }
    func Render() string {
        var s = "B["
        for var i = 0; i < Children.Count; i++ {
            if i > 0 { s = s + "," }
            s = s + Children[i].Render()
        }
        return s + "]"
    }
}

func Make(flag bool) IItem {
    return BoxItem{
        if flag { TextItem{Content: "yes"} } else { BoxItem{ TextItem{Content: "inner"} } },
        "lit",
    }
}

let genericList = List[IItem]{
    if true { TextItem{Content: "g1"} } else { BoxItem{} },
}

Console.WriteLine(Make(true).Render())
Console.WriteLine(Make(false).Render())
Console.WriteLine(genericList[0].Render())`
        let expected = string.Join(Environment.NewLine, []string{"B[T:yes,T:lit]", "B[B[T:inner],T:lit]", "T:g1"}) +
            Environment.NewLine
        Assert.Equal(expected, CompileAndRun(source))
    }

    @Fact
    func ImportedClr_IncompatibleIfBranches_ReportsGS0155AtBadBranch_NotGS0159() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo

func Bad(flag bool) Blob {
    return Column{
        Gap: 4.0,
        if flag { Text{Content: "yes"} } else { 42 },
    }
}`
        let (exit, diagnostics) = CompileExpectingFailure(source, fixture.AssemblyPath)
        Assert.NotEqual(0, exit)
        Assert.True(diagnostics.Contains("GS0155"), "unexpected diagnostics:\n" + diagnostics)
        Assert.Contains("(7,49", diagnostics)
        Assert.DoesNotContain("GS0159", diagnostics)
    }

    @Fact
    func ImportedClr_OverloadedAdd_IncompatibleIfBranches_ReportsGS0263_NotGS0159() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo

func Bad(flag bool) OverloadedColumn {
    return OverloadedColumn{
        Tag: "x",
        if flag { ImpA{TextA: "a"} } else { 42 },
    }
}`
        let (exit, diagnostics) = CompileExpectingFailure(source, fixture.AssemblyPath)
        Assert.NotEqual(0, exit)
        Assert.True(diagnostics.Contains("GS0263"), "unexpected diagnostics:\n" + diagnostics)
        Assert.Contains("(7,9", diagnostics)
        Assert.DoesNotContain("GS0159", diagnostics)
    }

    @Fact
    func SourceInterfaceList_IncompatibleIfBranches_ReportsGS0155AtBadBranch_NotIListHijackOrGS0159() {
        let source = `package App
import System.Collections.Generic

interface IItem { }
class ItemA : IItem { }

func Bad(flag bool) List[IItem] {
    return List[IItem]{
        if flag { ItemA{} } else { 42 },
    }
}`
        let (exit, diagnostics) = CompileExpectingFailure(source)
        Assert.NotEqual(0, exit)
        Assert.True(diagnostics.Contains("GS0155"), "unexpected diagnostics:\n" + diagnostics)
        Assert.Contains("(9,36", diagnostics)
        Assert.DoesNotContain("GS0159", diagnostics)
    }

    @Fact
    func SourceOverloadedAdd_IncompatibleIfBranches_ReportsGS0263_NotGS0159OrGS0267() {
        let source = `package App

interface IItem { }
class ItemA : IItem { }

class Bag {
    func Add(item IItem) { }
    func Add(raw string) { }
}

func Bad(flag bool) Bag {
    return Bag{
        if flag { ItemA{} } else { 42 },
    }
}`
        let (exit, diagnostics) = CompileExpectingFailure(source)
        Assert.NotEqual(0, exit)
        Assert.True(diagnostics.Contains("GS0263"), "unexpected diagnostics:\n" + diagnostics)
        Assert.Contains("(13,9", diagnostics)
        Assert.DoesNotContain("GS0159", diagnostics)
        Assert.DoesNotContain("GS0266", diagnostics)
        Assert.DoesNotContain("GS0267", diagnostics)
    }

    @Fact
    func NonCollectionType_ChildFirstNoParens_ReportsGS0369_NotGS0125() {
        let source = `package App

struct Point {
    var X int32 = 0
    var Y int32 = 0
}

let p = Point{ 1, 2 }`
        let (exit, diagnostics) = CompileExpectingFailure(source)
        Assert.NotEqual(0, exit)
        Assert.Contains("GS0369", diagnostics)
        Assert.DoesNotContain("GS0125", diagnostics)
    }

    @Fact
    func ImportedClr_InParameter_IfElseElement_CompilesVerifiesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System

func Run(flag bool) string {
    return InConsumer.Take(if flag { ImpA{TextA: "in-a"} } else { ImpB{TextB: "in-b"} })
}

Console.WriteLine(Run(true))
Console.WriteLine(Run(false))`
        Assert.Equal(
            "in:A(in-a)${Environment.NewLine}in:B(in-b)${Environment.NewLine}",
            CompileAndRun(source, fixture.AssemblyPath)
        )
    }

    @Fact
    func ImportedClr_ExplicitInterfaceTypedAdd_NotRemovedBySameArityOtherOverload() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System

class Local { }

func Build(flag bool) ExplicitBag[Local] {
    return ExplicitBag[Local]{
        if flag { ImpA{TextA: "ea"} } else { ImpB{TextB: "eb"} },
        "raw",
    }
}

Console.WriteLine(Build(true).Summary())
Console.WriteLine(Build(false).Summary())`
        Assert.Equal(
            "A(ea),S(raw)${Environment.NewLine}B(eb),S(raw)${Environment.NewLine}",
            CompileAndRun(source, fixture.AssemblyPath)
        )
    }

    @Fact
    func ImportedClr_UnifiedCommonBase_RebindsToInterfaceTarget_CompilesVerifiesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System
import System.Collections.Generic

func Pick(flag bool) OverloadedColumn {
    return OverloadedColumn{
        Tag: "base",
        if flag { SharedSubA{LabelA: "sa"} } else { SharedSubB{LabelB: "sb"} },
    }
}

let items = List[IBlob]{
    if true { SharedSubA{LabelA: "la"} } else { SharedSubB{LabelB: "lb"} },
    if false { SharedSubA{LabelA: "la"} } else { SharedSubB{LabelB: "lb"} },
}
let viaInTrue = InConsumer.Take(if true { SharedSubA{LabelA: "ia"} } else { SharedSubB{LabelB: "ib"} })
let viaInFalse = InConsumer.Take(if false { SharedSubA{LabelA: "ia"} } else { SharedSubB{LabelB: "ib"} })

Console.WriteLine(Pick(true).Summary())
Console.WriteLine(Pick(false).Summary())
Console.WriteLine(items[0].Kind() + "," + items[1].Kind())
Console.WriteLine(viaInTrue + "|" + viaInFalse)`
        let expected = string.Join(
            Environment.NewLine,
            []string{"base:SA(sa)", "base:SB(sb)", "SA(la),SB(lb)", "in:SA(ia)|in:SB(ib)"}
        ) +
            Environment.NewLine
        Assert.Equal(expected, CompileAndRun(source, fixture.AssemblyPath))
    }

    @Fact
    func ChildFirst_NoParens_AwaitAndChannelReceive_CompilesVerifiesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System
import System.Threading.Tasks

async func MakeChild() Task[Blob] {
    await Task.Yield()
    return Text{Content: "awaited"}
}

async func BuildAsync() Task[Blob] {
    return Container{ await MakeChild() }
}

func BuildFromChannel() Blob {
    let ch = chan[Blob](1)
    ch <- Text{Content: "from-chan"}
    return Container{ <-ch }
}

Console.WriteLine(BuildAsync().GetAwaiter().GetResult().Describe())
Console.WriteLine(BuildFromChannel().Describe())`
        Assert.Equal(
            "Container[Text(awaited)]${Environment.NewLine}Container[Text(from-chan)]${Environment.NewLine}",
            CompileAndRun(source, fixture.AssemblyPath)
        )
    }

    @Fact
    func ImportedClr_ParenthesizedChainedTernary_CompilesVerifiesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System
import System.Collections.Generic

func Pick(c1 bool, c2 bool) List[IBlob] {
    return List[IBlob]{
        c1 ? ImpA{TextA: "a"} : (c2 ? ImpB{TextB: "b"} : ImpC{TextC: "c"}),
    }
}

Console.WriteLine(Pick(true, false)[0].Kind())
Console.WriteLine(Pick(false, true)[0].Kind())
Console.WriteLine(Pick(false, false)[0].Kind())`
        let expected = string.Join(Environment.NewLine, []string{"A(a)", "B(b)", "C(c)"}) + Environment.NewLine
        Assert.Equal(expected, CompileAndRun(source, fixture.AssemblyPath))
    }

    @Fact
    func ImportedClr_GenericSharedBase_PreservesSymbolicTypeArguments() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System

class Local {
    var Value int32 = 0
}

func Pick(flag bool) int32 {
    let chosen = if flag {
        GenericSubA[Local]{ Item: Local{ Value: 11 } }
    } else {
        GenericSubB[Local]{ Item: Local{ Value: 22 } }
    }
    return chosen.Item.Value
}

Console.WriteLine(Pick(true))
Console.WriteLine(Pick(false))`
        Assert.Equal("11${Environment.NewLine}22${Environment.NewLine}", CompileAndRun(source, fixture.AssemblyPath))
    }

    @Fact
    func ImportedClr_MixedDeferredAndUnifiedElseIfChain_CompilesVerifiesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System

func Pick(mode int32) OverloadedColumn {
    return OverloadedColumn{
        Tag: "mix",
        if mode == 0 { ImpA{TextA: "a"} } else if mode == 1 { SharedSubA{LabelA: "sa"} } else { SharedSubB{LabelB: "sb"} },
    }
}

Console.WriteLine(Pick(0).Summary())
Console.WriteLine(Pick(1).Summary())
Console.WriteLine(Pick(2).Summary())`
        let expected = string.Join(Environment.NewLine, []string{"mix:A(a)", "mix:SA(sa)", "mix:SB(sb)"}) +
            Environment.NewLine
        Assert.Equal(expected, CompileAndRun(source, fixture.AssemblyPath))
    }

    @Fact
    func ImportedClr_CoalesceWithBlockTrailingDefault_CompilesVerifiesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System

func Run(a string?) string {
    return CoalesceConsumer.Take(a ?? { let marker = 0 default }, 1)
}

Console.WriteLine(Run("hi"))
Console.WriteLine(Run(nil))`
        Assert.Equal(
            "s:hi:1${Environment.NewLine}s:<nil>:1${Environment.NewLine}",
            CompileAndRun(source, fixture.AssemblyPath)
        )
    }

    @Fact
    func SourceAdd_WithImportedUnifiedBaseBranches_RebindsToInterfaceTarget() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System
import System.Collections.Generic

class SourceBag {
    var Items List[string] = List[string]()
    func Add(item IBlob) { Items.Add(item.Kind()) }
    func Add(raw string) { Items.Add("S(" + raw + ")") }
    func Summary() string { return string.Join(",", Items) }
}

func (b SourceBag) Push(item IBlob) {
    b.Items.Add("ext:" + item.Kind())
}

func Build(flag bool) SourceBag {
    let bag = SourceBag{
        if flag { SharedSubA{LabelA: "sa"} } else { SharedSubB{LabelB: "sb"} },
        "raw",
    }
    bag.Push(if !flag { SharedSubA{LabelA: "ea"} } else { SharedSubB{LabelB: "eb"} })
    return bag
}

Console.WriteLine(Build(true).Summary())
Console.WriteLine(Build(false).Summary())`
        Assert.Equal(
            "SA(sa),S(raw),ext:SB(eb)${Environment.NewLine}SB(sb),S(raw),ext:SA(ea)${Environment.NewLine}",
            CompileAndRun(source, fixture.AssemblyPath)
        )
    }

    @Fact
    func ImportedClr_ParamsArray_WithDeferredAndUnifiedIfElse_CompilesVerifiesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System

func PackSource(items ...IBlob) string {
    var result = ""
    for var i = 0; i < items.Length; i++ {
        if i > 0 { result = result + "," }
        result = result + items[i].Kind()
    }
    return result
}

func RunClr(flag bool) string {
    return ParamsConsumer.Take(
        if flag { ImpA{TextA: "pa"} } else { ImpB{TextB: "pb"} },
        if !flag { SharedSubA{LabelA: "sa"} } else { SharedSubB{LabelB: "sb"} }
    )
}

func RunSource(flag bool) string {
    return PackSource(
        if flag { ImpA{TextA: "pa"} } else { ImpB{TextB: "pb"} },
        if !flag { SharedSubA{LabelA: "sa"} } else { SharedSubB{LabelB: "sb"} }
    )
}

Console.WriteLine(RunClr(true))
Console.WriteLine(RunClr(false))
Console.WriteLine(RunSource(true))
Console.WriteLine(RunSource(false))`
        let expected = string.Join(
            Environment.NewLine,
            []string{"A(pa),SB(sb)", "B(pb),SA(sa)", "A(pa),SB(sb)", "B(pb),SA(sa)"}
        ) +
            Environment.NewLine
        Assert.Equal(expected, CompileAndRun(source, fixture.AssemblyPath))
    }

    @Fact
    func OverloadedTake_WithBlockExpressionPlainTail_DoesNotStackOverflow() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System

class SourceBlockConsumer {
    func Take(value string) string { return "src-s:" + value }
    func Take(value int32) string { return "src-i:" + value.ToString() }
}

let src = SourceBlockConsumer{}
Console.WriteLine(BlockConsumer.Take({ let n = 0 1 }))
Console.WriteLine(src.Take({ let n = 0 2 }))`
        Assert.Equal(
            "clr-i:1${Environment.NewLine}src-i:2${Environment.NewLine}",
            CompileAndRun(source, fixture.AssemblyPath)
        )
    }

    @Fact
    func ImportedClr_TernaryWithNestedCoalesceNullableLeft_CompilesVerifiesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System

func Build(flag bool, a ImpA?) OverloadedColumn {
    return OverloadedColumn{
        Tag: "nc",
        flag ? ImpC{TextC: "c"} : (a ?? ImpB{TextB: "b"}),
    }
}

Console.WriteLine(Build(true, nil).Summary())
Console.WriteLine(Build(false, ImpA{TextA: "a"}).Summary())
Console.WriteLine(Build(false, nil).Summary())`
        let expected = string.Join(Environment.NewLine, []string{"nc:C(c)", "nc:A(a)", "nc:B(b)"}) + Environment.NewLine
        Assert.Equal(expected, CompileAndRun(source, fixture.AssemblyPath))
    }

    @Fact
    func ImportedClr_ByteTarget_TernaryWithBareDefaultAndConstant_CompilesVerifiesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System

func RunClr(flag bool) string {
    return ByteConsumer.Take(flag ? default : 1)
}

func RunSource(flag bool) string {
    return TakeByte(flag ? default : 1)
}

func TakeByte(value uint8) string {
    return "src-b:" + value.ToString()
}

Console.WriteLine(RunClr(true))
Console.WriteLine(RunClr(false))
Console.WriteLine(RunSource(true))
Console.WriteLine(RunSource(false))`
        let expected = string.Join(Environment.NewLine, []string{"clr-b:0", "clr-b:1", "src-b:0", "src-b:1"}) +
            Environment.NewLine
        Assert.Equal(expected, CompileAndRun(source, fixture.AssemblyPath))
    }

    @Fact
    func ImportedClr_ListOfInterface_UnifiedCommonBaseWithNonImplementingBranch_FailsAtCompileTime() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System.Collections.Generic

func Bad(flag bool) List[IBlob] {
    return List[IBlob]{
        if flag { SharedSubA{LabelA: "a"} } else { SharedNonBlob{Note: "nope"} },
    }
}

let _ = Bad(false)`
        let (exit, diagnostics) = CompileExpectingFailure(source, fixture.AssemblyPath)
        Assert.NotEqual(0, exit)
        Assert.DoesNotContain("GS0634", diagnostics)
        Assert.True(diagnostics.Contains("GS0156"), "unexpected diagnostics:\n" + diagnostics)
        Assert.DoesNotContain("GS0159", diagnostics)
    }

    @Fact
    func ImportedClr_ParamsAdd_IncompatibleIfBranches_ReportsElementTargetNotArray() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let singleSource = `package Probe
import Goo

func Bad(flag bool) ParamsBag {
    return ParamsBag{
        if flag { ImpA{TextA: "a"} } else { 42 },
    }
}

let _ = Bad(false)`
        let (singleExit, singleDiagnostics) = CompileExpectingFailure(singleSource, fixture.AssemblyPath)
        Assert.NotEqual(0, singleExit)
        Assert.True(singleDiagnostics.Contains("GS0155"), "unexpected single diagnostics:\n" + singleDiagnostics)
        Assert.Contains("to 'Goo.IBlob'", singleDiagnostics)
        Assert.DoesNotContain("[]Goo.IBlob", singleDiagnostics)
        Assert.DoesNotContain("GS0159", singleDiagnostics)

        let multiSource = `package Probe
import Goo

func Bad(flag bool) string {
    return ParamsConsumer.Take(
        ImpA{TextA: "ok"},
        if flag { ImpA{TextA: "a"} } else { 42 }
    )
}

let _ = Bad(false)`
        let (multiExit, multiDiagnostics) = CompileExpectingFailure(multiSource, fixture.AssemblyPath)
        Assert.NotEqual(0, multiExit)
        Assert.True(multiDiagnostics.Contains("GS0155"), "unexpected multi diagnostics:\n" + multiDiagnostics)
        Assert.Contains("to 'Goo.IBlob'", multiDiagnostics)
        Assert.DoesNotContain("GS0159", multiDiagnostics)
    }

    @Fact
    func SourceVariadic_IncompatibleIfBranches_ReportsElementTargetNotGS0267() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo

class VariadicHost {
    func F(n int32, items ...IBlob) { }
    func F(n string, items ...IBlob) { }
}

func Bad(flag bool) {
    let host = VariadicHost{}
    host.F(1, ImpA{TextA: "ok"}, if flag { ImpA{TextA: "a"} } else { 42 })
}

Bad(false)`
        let (exit, diagnostics) = CompileExpectingFailure(source, fixture.AssemblyPath)
        Assert.NotEqual(0, exit)
        Assert.True(diagnostics.Contains("GS0155"), "unexpected diagnostics:\n" + diagnostics)
        Assert.Contains("to 'Goo.IBlob'", diagnostics)
        Assert.DoesNotContain("GS0267", diagnostics)
        Assert.DoesNotContain("GS0266", diagnostics)
    }

    @Fact
    func ImportedClr_NestedTrueArmTernaryAndIf_CompilesVerifiesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System
import System.Collections.Generic

func PickTernary(c1 bool, c2 bool) List[IBlob] {
    return List[IBlob]{
        c1 ? (c2 ? ImpA{TextA: "a"} : ImpB{TextB: "b"}) : ImpC{TextC: "c"},
    }
}

func PickIf(c1 bool, c2 bool) List[IBlob] {
    return List[IBlob]{
        if c1 { if c2 { ImpA{TextA: "ia"} } else { ImpB{TextB: "ib"} } } else { ImpC{TextC: "ic"} },
    }
}

Console.WriteLine(PickTernary(true, true)[0].Kind() + "," + PickTernary(true, false)[0].Kind() + "," + PickTernary(false, true)[0].Kind())
Console.WriteLine(PickIf(true, true)[0].Kind() + "," + PickIf(true, false)[0].Kind() + "," + PickIf(false, true)[0].Kind())`
        let expected = string.Join(Environment.NewLine, []string{"A(a),B(b),C(c)", "A(ia),B(ib),C(ic)"}) +
            Environment.NewLine
        Assert.Equal(expected, CompileAndRun(source, fixture.AssemblyPath))
    }

    @Fact
    func ImportedClr_AnnotatedGenericReturns_UnifyToAnnotatedBase() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System

func Pick(flag bool) string {
    let chosen = if flag { AnnotatedFactory.MakeA() } else { AnnotatedFactory.MakeB() }
    return chosen.Item ?? "<nil>"
}

Console.WriteLine(Pick(true))
Console.WriteLine(Pick(false))`
        Assert.Equal(
            "ann-a${Environment.NewLine}<nil>${Environment.NewLine}",
            CompileAndRun(source, fixture.AssemblyPath)
        )
    }

    @Fact
    func ImportedClr_QualifiedConversionCall_PreservesExplicitBaseConversion() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System

func Pick(flag bool) string {
    return ObjectOrBlobConsumer.Take(
        flag ? Goo.SharedBase(SharedSubA{LabelA: "a"}) : Goo.SharedBase(SharedSubB{LabelB: "b"})
    )
}

Console.WriteLine(Pick(true))
Console.WriteLine(Pick(false))`
        Assert.Equal(
            "obj:SharedSubA${Environment.NewLine}obj:SharedSubB${Environment.NewLine}",
            CompileAndRun(source, fixture.AssemblyPath)
        )
    }

    @Fact
    func ImportedClr_InterpolatedStringBranch_MatchesFormattableStringOverload() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System

func Run(flag bool, formatted FormattableString) string {
    return FormatConsumer.Take(if flag { "v=${1}" } else { formatted }, 1)
}

let pre FormattableString = "p=${2}"
Console.WriteLine(Run(true, pre))
Console.WriteLine(Run(false, pre))`
        Assert.Equal(
            "fmt:v=1:1${Environment.NewLine}fmt:p=2:1${Environment.NewLine}",
            CompileAndRun(source, fixture.AssemblyPath)
        )
    }

    @Fact
    func SourceFunctionPointer_NamedUnifiedBranchyArgument_CompilesVerifiesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System

func Describe(value IBlob) string {
    return "fp:" + value.Kind()
}

func Run(flag bool) string {
    unsafe {
        let fp *func(IBlob) string = &Describe
        return fp(value: if flag { SharedSubA{LabelA: "fa"} } else { SharedSubB{LabelB: "fb"} })
    }
}

Console.WriteLine(Run(true))
Console.WriteLine(Run(false))`
        // ILVerify does not yet implement ImportCalli for managed function pointers,
        // so verify compilation and native CoreCLR execution directly.
        Assert.Equal(
            "fp:SA(fa)${Environment.NewLine}fp:SB(fb)${Environment.NewLine}",
            CompileAndRun(source, fixture.AssemblyPath, verifyIl: false)
        )
    }

    @Fact
    func SourceOverloadedAdd_UnifiedBaseIncompatibleWithBoth_ReportsGS0267_NotGS0266() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo

class SourceBag {
    func Add(item IBlob) { }
    func Add(raw string) { }
}

func Bad(flag bool) SourceBag {
    return SourceBag{
        if flag { SharedSubA{LabelA: "a"} } else { SharedNonBlob{Note: "nope"} },
    }
}

let _ = Bad(false)`
        let (exit, diagnostics) = CompileExpectingFailure(source, fixture.AssemblyPath)
        Assert.NotEqual(0, exit)
        Assert.True(diagnostics.Contains("GS0267"), "unexpected diagnostics:\n" + diagnostics)
        Assert.DoesNotContain("GS0266", diagnostics)
    }

    @Fact
    func ImportedClr_BlockWithPrefixConditionalAndTrailingDeferredConditional_CompilesVerifiesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System
import System.Collections.Generic

func Build(b bool, c bool) List[IBlob] {
    return List[IBlob]{
        {
            let n = if b { 1 } else { 2 }
            if c { ImpA{TextA: "p" + n.ToString()} } else { ImpB{TextB: "q" + n.ToString()} }
        },
    }
}

Console.WriteLine(Build(true, true)[0].Kind())
Console.WriteLine(Build(false, false)[0].Kind())`
        Assert.Equal(
            "A(p1)${Environment.NewLine}B(q2)${Environment.NewLine}",
            CompileAndRun(source, fixture.AssemblyPath)
        )
    }

    @Fact
    func ImportedClr_CleanupBlockWithUnifiedBaseTail_RebindsToInterfaceTarget() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System
import System.IO

func Build(flag bool) OverloadedColumn {
    return OverloadedColumn{
        Tag: "clean",
        {
            using let s = MemoryStream()
            flag ? SharedSubA{LabelA: "ca"} : SharedSubB{LabelB: "cb"}
        },
    }
}

Console.WriteLine(Build(true).Summary())
Console.WriteLine(Build(false).Summary())`
        Assert.Equal(
            "clean:SA(ca)${Environment.NewLine}clean:SB(cb)${Environment.NewLine}",
            CompileAndRun(source, fixture.AssemblyPath)
        )
    }

    @Fact
    func ImportedClr_OptionalTrailingParameter_IncompatibleIfBranches_ReportsGS0155_NotGS0159() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo

func Bad(flag bool) OptionalAddBag {
    return OptionalAddBag{
        if flag { ImpA{TextA: "a"} } else { 42 },
    }
}

let _ = Bad(false)`
        let (exit, diagnostics) = CompileExpectingFailure(source, fixture.AssemblyPath)
        Assert.NotEqual(0, exit)
        Assert.True(diagnostics.Contains("GS0155"), "unexpected diagnostics:\n" + diagnostics)
        Assert.Contains("to 'Goo.IBlob'", diagnostics)
        Assert.DoesNotContain("GS0159", diagnostics)
    }

    @Fact
    func ImportedClr_NestedIfLetThenBlock_DeferredIfElse_CompilesVerifiesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System
import System.Collections.Generic

func Pick(maybe string?, flag bool) List[IBlob] {
    return List[IBlob]{
        if let x = maybe { if flag { ImpA{TextA: x} } else { ImpB{TextB: x} } } else { ImpC{TextC: "none"} },
    }
}

Console.WriteLine(Pick("hi", true)[0].Kind())
Console.WriteLine(Pick("hi", false)[0].Kind())
Console.WriteLine(Pick(nil, true)[0].Kind())`
        let expected = string.Join(Environment.NewLine, []string{"A(hi)", "B(hi)", "C(none)"}) + Environment.NewLine
        Assert.Equal(expected, CompileAndRun(source, fixture.AssemblyPath))
    }

    @Fact
    func ImportedClr_NestedSwitchArms_OrdinaryAndDefault_CompilesVerifiesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System
import System.Collections.Generic

func Pick(n int32, flag bool) List[IBlob] {
    return List[IBlob]{
        switch n {
            case 0: if flag { ImpA{TextA: "c0a"} } else { ImpB{TextB: "c0b"} }
            default: if flag { ImpB{TextB: "da"} } else { ImpC{TextC: "dc"} }
        },
    }
}

Console.WriteLine(Pick(0, true)[0].Kind())
Console.WriteLine(Pick(0, false)[0].Kind())
Console.WriteLine(Pick(1, true)[0].Kind())
Console.WriteLine(Pick(1, false)[0].Kind())`
        let expected = string.Join(Environment.NewLine, []string{"A(c0a)", "B(c0b)", "B(da)", "C(dc)"}) +
            Environment.NewLine
        Assert.Equal(expected, CompileAndRun(source, fixture.AssemblyPath))
    }

    @Fact
    func ImportedClr_CoalesceWithBranchyLeftAndRight_CompilesVerifiesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System

func Build(flag bool, a ImpA?, leftA SharedSubA?, leftB SharedSubB?) OverloadedColumn {
    return OverloadedColumn{
        Tag: "cr",
        a ?? (flag ? SharedSubA{LabelA: "ra"} : SharedSubB{LabelB: "rb"}),
        (flag ? leftA : leftB) ?? ImpC{TextC: "fb"},
    }
}

Console.WriteLine(Build(true, nil, SharedSubA{LabelA: "la"}, nil).Summary())
Console.WriteLine(Build(false, nil, nil, SharedSubB{LabelB: "lb"}).Summary())
Console.WriteLine(Build(true, ImpA{TextA: "a"}, nil, nil).Summary())`
        let expected = string.Join(
            Environment.NewLine,
            []string{"cr:SA(ra),SA(la)", "cr:SB(rb),SB(lb)", "cr:A(a),C(fb)"}
        ) +
            Environment.NewLine
        Assert.Equal(expected, CompileAndRun(source, fixture.AssemblyPath))
    }

    @Fact
    func ImportedClr_CoalesceWithDeferredNullableConditionalLeft_CompilesVerifiesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System
import System.Collections.Generic

func Build(flag bool, a ImpA?, b ImpB?) List[IBlob] {
    return List[IBlob]{
        (flag ? a : b) ?? ImpC{TextC: "fb"},
    }
}

Console.WriteLine(Build(true, ImpA{TextA: "a"}, nil)[0].Kind())
Console.WriteLine(Build(false, nil, ImpB{TextB: "b"})[0].Kind())
Console.WriteLine(Build(false, ImpA{TextA: "a"}, nil)[0].Kind())`
        let expected = string.Join(Environment.NewLine, []string{"A(a)", "B(b)", "C(fb)"}) + Environment.NewLine
        Assert.Equal(expected, CompileAndRun(source, fixture.AssemblyPath))
    }

    @Fact
    func ImportedClr_CoalesceWithNilBranchConditionalLeft_CompilesVerifiesAndRuns() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System
import System.Collections.Generic

func Build(flag bool, a ImpA?) List[IBlob] {
    return List[IBlob]{
        (flag ? a : nil) ?? ImpB{TextB: "fb"},
    }
}

Console.WriteLine(Build(true, ImpA{TextA: "a"})[0].Kind())
Console.WriteLine(Build(true, nil)[0].Kind())
Console.WriteLine(Build(false, ImpA{TextA: "a"})[0].Kind())`
        let expected = string.Join(Environment.NewLine, []string{"A(a)", "B(fb)", "B(fb)"}) + Environment.NewLine
        Assert.Equal(expected, CompileAndRun(source, fixture.AssemblyPath))
    }

    @Fact
    func ImportedClr_OptionalNonWideningAdd_BlocksExplicitObjectInterfaceAdd() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo

class Local { }

func Bad(flag bool) OptionalErasedBag[Local] {
    return OptionalErasedBag[Local]{
        if flag { ImpA{TextA: "a"} } else { 42 },
    }
}

let _ = Bad(false)`
        let (exit, diagnostics) = CompileExpectingFailure(source, fixture.AssemblyPath)
        Assert.NotEqual(0, exit)
        Assert.DoesNotContain("GS0634", diagnostics)
        Assert.True(diagnostics.Contains("GS0155"), "unexpected diagnostics:\n" + diagnostics)
        Assert.Contains("to 'Goo.IBlob'", diagnostics)
        Assert.DoesNotContain("GS0159", diagnostics)
    }

    @Fact
    func ImportedClr_CheckedAndUncheckedUnifiedBranchy_PreservesOverflowContext() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo6480")
        let source = `package Probe
import Goo
import System
import System.Collections.Generic

class SourceBag {
    var Items List[string] = List[string]()
    func Add(item IBlob) { Items.Add(item.Kind()) }
    func Summary() string { return string.Join(",", Items) }
}

func RunChecked(flag bool, n int32) string {
    try {
        let col = OverloadedColumn{
            Tag: "chk",
            checked(flag ? SharedSubA{LabelA: (n + 1).ToString()} : SharedSubB{LabelB: "b"}),
        }
        return col.Summary()
    } catch (OverflowException) {
        return "overflow"
    }
}

func RunUncheckedInsideChecked(flag bool, n int32) string {
    checked {
        let col = OverloadedColumn{
            Tag: "unchk",
            unchecked(flag ? SharedSubA{LabelA: (n + 1).ToString()} : SharedSubB{LabelB: "b"}),
        }
        return col.Summary()
    }
}

func RunSourceChecked(flag bool, n int32) string {
    try {
        let bag = SourceBag{
            checked(flag ? SharedSubA{LabelA: (n + 1).ToString()} : SharedSubB{LabelB: "b"}),
        }
        return bag.Summary()
    } catch (OverflowException) {
        return "src-overflow"
    }
}

Console.WriteLine(RunChecked(true, int32.MaxValue))
Console.WriteLine(RunUncheckedInsideChecked(true, int32.MaxValue))
Console.WriteLine(RunSourceChecked(true, int32.MaxValue))`
        let expected = string.Join(Environment.NewLine, []string{"overflow", "unchk:SA(-2147483648)", "src-overflow"}) +
            Environment.NewLine
        Assert.Equal(expected, CompileAndRun(source, fixture.AssemblyPath))
    }

    @Fact
    func ImportedClr_AllowNullAndBareDefaultDeferredConditionals_BindAndRun() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo", deterministic: true)
        let source = `package Issue6480.AllowNullAndBareDefault
import System
import Goo

func Run(a bool, b bool) string {
    let bag = AllowNullBag{
        if a { ImpA{TextA: "a"} } else { nil },
        a ? default : (b ? ImpA{TextA: "ba"} : ImpB{TextB: "bb"}),
        a ? default : default,
        a ? nil : (b ? ImpA{TextA: "na"} : ImpB{TextB: "nb"}),
    }
    return bag.Summary()
}

Console.WriteLine(Run(true, false))
Console.WriteLine(Run(false, true))
Console.WriteLine(Run(false, false))`
        let expected = string.Join(
            Environment.NewLine,
            []string{"A(a),null,null,null", "null,A(ba),null,A(na)", "null,B(bb),null,B(nb)"}
        ) +
            Environment.NewLine
        Assert.Equal(expected, CompileAndRun(source, fixture.AssemblyPath))
    }

    @Fact
    func UnifiedBranchyArgument_UsesBaseImplicitConversionOperator_AcrossByValueInParamsAndVariadic() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo", deterministic: true)
        let source = `package Issue6480.BaseImplicitOperator
import System
import Goo

func TakeSrc(s string) string -> "src:" + s
func TakeVar(items ...string) string -> "var:" + items[0]

func Run(flag bool) string {
    let a = StringConsumer.Take(flag ? ConvLeft{} : ConvRight{})
    let b = StringConsumer.TakeIn(flag ? ConvLeft{} : ConvRight{})
    let c = StringConsumer.TakeParams(flag ? ConvLeft{} : ConvRight{})
    let d = TakeSrc(flag ? ConvLeft{} : ConvRight{})
    let e = TakeVar(flag ? ConvLeft{} : ConvRight{})
    return "$a|$b|$c|$d|$e"
}

Console.WriteLine(Run(true))
Console.WriteLine(Run(false))`
        let expected = string.Join(
            Environment.NewLine,
            []string{"val:base|in:base|params:base|src:base|var:base", "val:base|in:base|params:base|src:base|var:base"}
        ) +
            Environment.NewLine
        Assert.Equal(expected, CompileAndRun(source, fixture.AssemblyPath))
    }

    @Fact
    func NullCoalesce_NaturalBranchyOperands_PreserveWideningBeforeBoxingToObject() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo", deterministic: true)
        let source = `package Issue6480.NullCoalesceNaturalTyping
import System
import Goo

func RhsBranchy(x int32?, y int64, flag bool) object {
    return x ?? (flag ? y : y)
}

func LhsBranchy(x int32?, y int64, flag bool) object {
    return (flag ? x : x) ?? y
}

func ContextualRhs(a ImpA?, flag bool) IBlob {
    return a ?? (flag ? SharedSubA{LabelA: "sa"} : SharedSubB{LabelB: "sb"})
}

Console.WriteLine(RhsBranchy(1, 2, true).GetType().Name)
Console.WriteLine(RhsBranchy(nil, 2, true).GetType().Name)
Console.WriteLine(LhsBranchy(1, 2, true).GetType().Name)
Console.WriteLine(ContextualRhs(nil, true).Kind())
Console.WriteLine(ContextualRhs(nil, false).Kind())`
        let expected = string.Join(Environment.NewLine, []string{"Int64", "Int64", "Int64", "SA(sa)", "SB(sb)"}) +
            Environment.NewLine
        Assert.Equal(expected, CompileAndRun(source, fixture.AssemblyPath))
    }

    @Fact
    func ImportedClr_ExplicitParamsObjectInterfaceAdd_BlocksIncompatibleBranchy_PreservesValidArrayArg() {
        using let fixture = CSharpFixture(ImportedGooLibrary, assemblyName: "Goo", deterministic: true)
        let badSource = `package Issue6480.ExplicitParamsObjectBad
import Goo

class Local { }

func Bad(flag bool) ParamsErasedBag[Local] {
    return ParamsErasedBag[Local]{
        flag ? ImpA{TextA: "a"} : 42,
    }
}

let _ = Bad(false)`
        let (exit, diagnostics) = CompileExpectingFailure(badSource, fixture.AssemblyPath)
        Assert.NotEqual(0, exit)
        Assert.DoesNotContain("GS0634", diagnostics)
        Assert.DoesNotContain("GS0159", diagnostics)
        Assert.Contains("GS0155", diagnostics)

        let okSource = `package Issue6480.ExplicitParamsObjectArrayOk
import System
import Goo

class Local { }

func Good(flag bool) string {
    let bag = ParamsErasedBag[Local]{
        flag ? []object{"a", "b"} : []object{"c"},
    }
    return bag.Summary()
}

Console.WriteLine(Good(true))
Console.WriteLine(Good(false))`
        let expected = string.Join(Environment.NewLine, []string{"objs:2", "objs:1"}) + Environment.NewLine
        Assert.Equal(expected, CompileAndRun(okSource, fixture.AssemblyPath))
    }

    shared {
        private const ImportedGooLibrary string = `#nullable enable
using System.Collections.Generic;
using System.Globalization;
using System.Linq;

namespace Goo {
    public abstract class Blob {
        public abstract string Describe();
    }

    public class Text : Blob {
        public string Content { get; set; } = "";
        public override string Describe() => "Text(" + Content + ")";
    }

    public class Container : Blob {
        private readonly List<Blob> _children = new();
        public double Padding { get; set; }
        public void Add(Blob child) => _children.Add(child);
        public override string Describe() => "Container[" + string.Join(",", _children.Select(c => c.Describe())) + "]";
    }

    public class Column : Blob {
        private readonly List<Blob> _children = new();
        public double Gap { get; set; }
        public void Add(Blob child) => _children.Add(child);
        public override string Describe() =>
            "Column(" + Gap.ToString(CultureInfo.InvariantCulture) + ")[" +
            string.Join(",", _children.Select(c => c.Describe())) + "]";
    }

    public interface IBlob {
        string Kind();
    }

    public class ImpA : IBlob {
        public string TextA { get; set; } = "";
        public string Kind() => "A(" + TextA + ")";
    }

    public class ImpB : IBlob {
        public string TextB { get; set; } = "";
        public string Kind() => "B(" + TextB + ")";
    }

    public class ImpC : IBlob {
        public string TextC { get; set; } = "";
        public string Kind() => "C(" + TextC + ")";
    }

    public class OverloadedColumn {
        private readonly List<string> _items = new();
        public string Tag { get; set; } = "";
        public void Add(IBlob child) => _items.Add(child.Kind());
        public void Add(string raw) => _items.Add("S(" + raw + ")");
        public string Summary() => Tag + ":" + string.Join(",", _items);
    }

    public class SharedBase { }

    public class SharedSubA : SharedBase, IBlob {
        public string LabelA { get; set; } = "";
        public string Kind() => "SA(" + LabelA + ")";
    }

    public class SharedSubB : SharedBase, IBlob {
        public string LabelB { get; set; } = "";
        public string Kind() => "SB(" + LabelB + ")";
    }

    public class SharedNonBlob : SharedBase {
        public string Note { get; set; } = "";
    }

    public static class InConsumer {
        public static string Take(in IBlob value) => "in:" + value.Kind();
    }

    public interface IExplicitBag {
        void Add(IBlob child);
    }

    public class ExplicitBag<T> : IExplicitBag {
        private readonly List<string> _items = new();
        void IExplicitBag.Add(IBlob child) => _items.Add(child.Kind());
        public void Add(string raw) => _items.Add("S(" + raw + ")");
        public string Summary() => string.Join(",", _items);
    }

    public class GenericBase<T> {
        public T Item { get; set; } = default!;
    }

    public class GenericSubA<T> : GenericBase<T> {
        public int ExtraA { get; set; }
    }

    public class GenericSubB<T> : GenericBase<T> {
        public string ExtraB { get; set; } = "";
    }

    public static class CoalesceConsumer {
        public static string Take(string? value, int n) => "s:" + (value ?? "<nil>") + ":" + n;
        public static string Take(int value, int n) => "i:" + value + ":" + n;
    }

    public static class ParamsConsumer {
        public static string Take(params IBlob[] items) => string.Join(",", items.Select(i => i.Kind()));
    }

    public static class BlockConsumer {
        public static string Take(string value) => "clr-s:" + value;
        public static string Take(int value) => "clr-i:" + value;
    }

    public static class ByteConsumer {
        public static string Take(byte value) => "clr-b:" + value;
    }

    public class ParamsBag {
        private readonly List<string> _items = new();
        public void Add(params IBlob[] items) {
            foreach (var item in items) _items.Add(item.Kind());
        }
    }

    public static class AnnotatedFactory {
        public static GenericSubA<string?> MakeA() => new() { Item = "ann-a" };
        public static GenericSubB<string?> MakeB() => new() { Item = null };
    }

    public static class ObjectOrBlobConsumer {
        public static string Take(IBlob value) => "blob:" + value.Kind();
        public static string Take(object value) => "obj:" + value.GetType().Name;
    }

    public static class FormatConsumer {
        public static string Take(System.FormattableString value, int n) => "fmt:" + value.ToString() + ":" + n;
        public static string Take(object value, string s) => "obj:" + value + ":" + s;
    }

    public class OptionalAddBag {
        private readonly List<string> _items = new();
        public void Add(IBlob child, int index = 0) => _items.Add(child.Kind() + "@" + index);
    }

    public interface IErasedBag {
        void Add(object item);
    }

    public class OptionalErasedBag<T> : IErasedBag {
        private readonly List<string> _items = new();
        public void Add(IBlob child, int index = 0) => _items.Add(child.Kind() + "@" + index);
        void IErasedBag.Add(object item) => _items.Add("obj:" + item);
    }

    public class AllowNullBag {
        private readonly List<string> _items = new();
        public void Add([System.Diagnostics.CodeAnalysis.AllowNull] IBlob child) =>
            _items.Add(child is null ? "null" : child.Kind());
        public string Summary() => string.Join(",", _items);
    }

    public class ConvBase {
        public static implicit operator string(ConvBase _) => "base";
    }

    public class ConvLeft : ConvBase {
        public static implicit operator string(ConvLeft _) => "left";
    }

    public class ConvRight : ConvBase {
        public static implicit operator string(ConvRight _) => "right";
    }

    public static class StringConsumer {
        public static string Take(string value) => "val:" + value;
        public static string TakeIn(in string value) => "in:" + value;
        public static string TakeParams(params string[] values) => "params:" + values[0];
    }

    public interface IErasedParamsBag {
        void Add(params object[] items);
    }

    public class ParamsErasedBag<T> : IErasedParamsBag {
        private readonly List<string> _items = new();
        public void Add(IBlob child) => _items.Add(child.Kind());
        void IErasedParamsBag.Add(params object[] items) => _items.Add("objs:" + items.Length);
        public string Summary() => string.Join(",", _items);
    }
}
`

        private func CompileAndRun(source string, extraReference string? = nil, verifyIl bool = true) string {
            let (exit, output, diagnostics) = Compile(
                source,
                run: true,
                extraReference: extraReference,
                verifyIl: verifyIl
            )
            Assert.True(exit == 0, "compile/run failed ($exit): $diagnostics")
            return output
        }

        private func CompileExpectingFailure(source string, extraReference string? = nil)(
            Exit int32,
            Diagnostics string
        ) {
            let (exit, _, diagnostics) = Compile(source, run: false, extraReference: extraReference)
            return (exit, diagnostics)
        }

        private func Compile(source string, run bool, extraReference string? = nil, verifyIl bool = true)(
            Exit int32,
            Output string,
            Diagnostics string
        ) {
            let workDir = Path.Combine(AppContext.BaseDirectory, "issue6480-tests", Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(workDir)
            try {
                let srcPath = Path.Combine(workDir, "Program.gs")
                let outPath = Path.Combine(workDir, "Program.dll")
                File.WriteAllText(srcPath, source)
                let args = List[string]{"/out:" + outPath, "/target:exe", "/targetframework:net10.0"}
                if extraReference != nil {
                    args.Add("/reference:" + extraReference)
                    let copiedRef = Path.Combine(workDir, Path.GetFileName(extraReference))
                    File.Copy(extraReference, copiedRef, overwrite: true)
                }
                args.Add(srcPath)
                using let compileOut = StringWriter()
                using let compileErr = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(compileOut)
                Console.SetError(compileErr)
                var compileExit int32
                try {
                    compileExit = Program.Main(args.ToArray())
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                let diagnostics = compileOut.ToString() + compileErr.ToString()
                if compileExit != 0 || !run {
                    return (compileExit, string.Empty, diagnostics)
                }
                if verifyIl {
                    if extraReference != nil {
                        IlVerifier.Verify(outPath, additionalReferences: []string{extraReference})
                    } else {
                        IlVerifier.Verify(outPath)
                    }
                }
                let runtimeConfigPath = Path.ChangeExtension(outPath, "runtimeconfig.json")
                File.WriteAllText(runtimeConfigPath, `{
  "runtimeOptions": {
    "tfm": "net10.0",
    "framework": { "name": "Microsoft.NETCore.App", "version": "10.0.0" }
  }
}`)
                let psi = ProcessStartInfo("dotnet", "exec \"" + outPath + "\""){
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false
                }
                using let proc = Process.Start(psi)!!
                let stdout = proc.StandardOutput.ReadToEnd()
                let stderr = proc.StandardError.ReadToEnd()
                proc.WaitForExit()
                if proc.ExitCode != 0 {
                    throw XunitException("exited " + proc.ExitCode.ToString() + `
stdout:
` + stdout + `
stderr:
` + stderr)
                }
                return (0, stdout.ReplaceLineEndings(Environment.NewLine), diagnostics)
            } finally {
                Directory.Delete(workDir, recursive: true)
            }
        }
    }
}
