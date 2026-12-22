// <copyright file="Issue5570SwitchCommonTypeOrderTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.Linq
import Xunit

/// Issue #5570: untargeted switch and conditional common-type inference must not depend on arm order.
open class Issue5570SwitchCommonTypeOrderTests {
    @Theory
    @InlineData("case 0: A()\n default: B()")
    @InlineData("case 0: B()\n default: A()")
    func Switch_IncomparableCommonInterfaces_RejectsBothOrdersWithGS0179(arms string) {
        let diagnostics = Bind(InterfaceHierarchy + `
func Pick(i int32) {
    let x = switch i {
        ` + arms + `
    }
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0179")
    }

    @Theory
    @InlineData("if c { A() } else { B() }")
    @InlineData("if c { B() } else { A() }")
    @InlineData("c ? A() : B()")
    @InlineData("c ? B() : A()")
    func Conditional_IncomparableCommonInterfaces_RejectsBothOrdersWithGS0263(expr string) {
        let diagnostics = Bind(InterfaceHierarchy + `
func Pick(c bool) {
    let x = ` + expr + `
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0263")
    }

    @Theory
    @InlineData("ILeft", "case 0: A()\n default: B()")
    @InlineData("ILeft", "case 0: B()\n default: A()")
    @InlineData("IRight", "case 0: A()\n default: B()")
    @InlineData("IRight", "case 0: B()\n default: A()")
    func Switch_IncomparableCommonInterfaces_WithExplicitTarget_CompilesInBothOrders(target string, arms string) {
        let diagnostics = Bind(InterfaceHierarchy + `
func Pick(i int32) ` + target + ` {
    let x ` + target + ` = switch i {
        ` + arms + `
    }
    return x
}
`)
        Assert.Empty(diagnostics)
    }

    @Theory
    @InlineData("case 0: DiamondA()\n default: DiamondB()")
    @InlineData("case 0: DiamondB()\n default: DiamondA()")
    func Switch_DiamondIncomparableMinimalInterfaces_RejectsBothOrdersWithGS0179(arms string) {
        let diagnostics = Bind(InterfaceHierarchy + `
func Pick(i int32) {
    let x = switch i {
        ` + arms + `
    }
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0179")
    }

    @Theory
    @InlineData("case 0: OnlyLeft()\n default: OnlyRight()")
    @InlineData("case 0: OnlyRight()\n default: OnlyLeft()")
    func Switch_DiamondDisjointBranches_InfersUniqueRootInBothOrders(arms string) {
        let scope_ = BindGlobalScope(InterfaceHierarchy + `
let i = 0
let x = switch i {
    ` + arms + `
}
`)
        Assert.Empty(scope_.Diagnostics)
        Assert.Equal("IRoot", scope_.Variables.Single((v VariableSymbol) -> v.Name == "x").Type.Name)
    }

    @Theory
    @InlineData("case 0: l\n default: r")
    @InlineData("case 0: r\n default: l")
    func Switch_InterfaceTypedArms_InfersSharedBaseInterfaceInBothOrders(arms string) {
        let scope_ = BindGlobalScope(InterfaceHierarchy + `
let l IDiamondLeft = OnlyLeft()
let r IDiamondRight = OnlyRight()
let i = 0
let x = switch i {
    ` + arms + `
}
`)
        Assert.Empty(scope_.Diagnostics)
        Assert.Equal("IRoot", scope_.Variables.Single((v VariableSymbol) -> v.Name == "x").Type.Name)
    }

    @Theory
    @InlineData("case 0: BaseFirstSub()\n default: SubOnly()")
    @InlineData("case 0: SubOnly()\n default: BaseFirstSub()")
    func Switch_SuperAndSubInterface_InfersMostSpecificSubInterfaceInBothOrders(arms string) {
        let scope_ = BindGlobalScope(InterfaceHierarchy + `
let i = 0
let x = switch i {
    ` + arms + `
}
`)
        Assert.Empty(scope_.Diagnostics)
        Assert.Equal("ISub", scope_.Variables.Single((v VariableSymbol) -> v.Name == "x").Type.Name)
    }

    @Theory
    @InlineData("case 0: BaseFirstSub()\n case 1: SubOnly()\n default: nil")
    @InlineData("case 0: SubOnly()\n case 1: BaseFirstSub()\n default: nil")
    @InlineData("case 0: nil\n case 1: BaseFirstSub()\n default: SubOnly()")
    func Switch_SuperAndSubInterfaceWithNil_InfersNullableSubInterfaceInAllOrders(arms string) {
        let scope_ = BindGlobalScope(InterfaceHierarchy + `
let i = 0
let x = switch i {
    ` + arms + `
}
`)
        Assert.Empty(scope_.Diagnostics)
        let nullable = Assert.IsType[NullableTypeSymbol](
            scope_.Variables.Single((v VariableSymbol) -> v.Name == "x").Type
        )
        Assert.Equal("ISub", nullable.UnderlyingType.Name)
    }

    @Theory
    @InlineData("case 0: DerivedFromBase1()\n default: DerivedFromBase2()")
    @InlineData("case 0: DerivedFromBase2()\n default: DerivedFromBase1()")
    func Switch_InheritedBaseClassInterface_InfersSharedInterfaceInBothOrders(arms string) {
        let scope_ = BindGlobalScope(InterfaceHierarchy + `
let i = 0
let x = switch i {
    ` + arms + `
}
`)
        Assert.Empty(scope_.Diagnostics)
        Assert.Equal("ICommon", scope_.Variables.Single((v VariableSymbol) -> v.Name == "x").Type.Name)
    }

    @Theory
    @InlineData("case 0: SharedBaseLeft()\n default: SharedBaseRight()")
    @InlineData("case 0: SharedBaseRight()\n default: SharedBaseLeft()")
    func Switch_SharedConcreteBaseAndIncomparableInterfaces_PrefersBaseInBothOrders(arms string) {
        let scope_ = BindGlobalScope(InterfaceHierarchy + `
let i = 0
let x = switch i {
    ` + arms + `
}
`)
        Assert.Empty(scope_.Diagnostics)
        Assert.Equal("SharedBase", scope_.Variables.Single((v VariableSymbol) -> v.Name == "x").Type.Name)
    }

    @Theory
    @InlineData("case 0: MutualA(1)\n default: MutualB(2)")
    @InlineData("case 0: MutualB(2)\n default: MutualA(1)")
    func Switch_MutualUserDefinedImplicitConversions_RejectsBothOrdersWithGS0179(arms string) {
        let diagnostics = Bind(ConversionTypes + `
func Pick(i int32) {
    let x = switch i {
        ` + arms + `
    }
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0179")
    }

    @Theory
    @InlineData("case 0: OneWaySrc(1)\n default: OneWayDst(2)")
    @InlineData("case 0: OneWayDst(2)\n default: OneWaySrc(1)")
    func Switch_OneWayUserDefinedImplicitConversion_InfersTargetInBothOrders(arms string) {
        let scope_ = BindGlobalScope(ConversionTypes + `
let i = 0
let x = switch i {
    ` + arms + `
}
`)
        Assert.Empty(scope_.Diagnostics)
        Assert.Equal("OneWayDst", scope_.Variables.Single((v VariableSymbol) -> v.Name == "x").Type.Name)
    }

    @Theory
    @InlineData("case 0: int16(1)\n case 1: 2\n default: int64(3)")
    @InlineData("case 0: int16(1)\n case 1: int64(3)\n default: 2")
    @InlineData("case 0: 2\n case 1: int16(1)\n default: int64(3)")
    @InlineData("case 0: 2\n case 1: int64(3)\n default: int16(1)")
    @InlineData("case 0: int64(3)\n case 1: int16(1)\n default: 2")
    @InlineData("case 0: int64(3)\n case 1: 2\n default: int16(1)")
    func Switch_ThreeNumericArms_AllPermutationsInferInt64(arms string) {
        let scope_ = BindGlobalScope(`
let i = 0
let x = switch i {
    ` + arms + `
}
`)
        Assert.Empty(scope_.Diagnostics)
        Assert.Equal(TypeSymbol.Int64, scope_.Variables.Single((v VariableSymbol) -> v.Name == "x").Type)
    }

    @Theory
    @InlineData("case 0: 1\n case 1: int64(2)\n default: 3.5")
    @InlineData("case 0: 1\n case 1: 3.5\n default: int64(2)")
    @InlineData("case 0: int64(2)\n case 1: 1\n default: 3.5")
    @InlineData("case 0: int64(2)\n case 1: 3.5\n default: 1")
    @InlineData("case 0: 3.5\n case 1: 1\n default: int64(2)")
    @InlineData("case 0: 3.5\n case 1: int64(2)\n default: 1")
    func Switch_IntAndFloatArms_AllPermutationsInferFloat64(arms string) {
        let scope_ = BindGlobalScope(`
let i = 0
let x = switch i {
    ` + arms + `
}
`)
        Assert.Empty(scope_.Diagnostics)
        Assert.Equal(TypeSymbol.Float64, scope_.Variables.Single((v VariableSymbol) -> v.Name == "x").Type)
    }

    @Theory
    @InlineData("case 0: int32(1)\n default: uint32(2)")
    @InlineData("case 0: uint32(2)\n default: int32(1)")
    func Switch_SignedAndUnsigned32_RejectsBothOrdersWithGS0179(arms string) {
        let diagnostics = Bind(`
func Pick(i int32) {
    let x = switch i {
        ` + arms + `
    }
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0179")
    }

    @Theory
    @InlineData("case 0: (nil, 1)\n case 1: (nil, 2)\n default: (\"x\", int64(3))")
    @InlineData("case 0: (nil, 1)\n case 1: (\"x\", int64(3))\n default: (nil, 2)")
    @InlineData("case 0: (\"x\", int64(3))\n case 1: (nil, 1)\n default: (nil, 2)")
    func Switch_ThreeTupleArmsWithNilAndWidening_AllPermutationsInferStringNullableAndInt64(arms string) {
        let scope_ = BindGlobalScope(`
let i = 0
let x = switch i {
    ` + arms + `
}
`)
        Assert.Empty(scope_.Diagnostics)
        let tuple = Assert.IsType[TupleTypeSymbol](scope_.Variables.Single((v VariableSymbol) -> v.Name == "x").Type)
        Assert.Equal(2, tuple.Arity)
        let first = Assert.IsType[NullableTypeSymbol](tuple.ElementTypes[0])
        Assert.Equal(TypeSymbol.String, first.UnderlyingType)
        Assert.Equal(TypeSymbol.Int64, tuple.ElementTypes[1])
    }

    @Theory
    @InlineData("case 0: (nil, BaseFirstSub())\n case 1: (nil, SubOnly())\n default: (\"x\", SubOnly())")
    @InlineData("case 0: (\"x\", SubOnly())\n case 1: (nil, BaseFirstSub())\n default: (nil, SubOnly())")
    @InlineData("case 0: (nil, SubOnly())\n case 1: (\"x\", BaseFirstSub())\n default: (nil, BaseFirstSub())")
    func Switch_ThreeTupleArmsWithNilAndSubInterface_AllPermutationsInferISub(arms string) {
        let scope_ = BindGlobalScope(InterfaceHierarchy + `
let i = 0
let x = switch i {
    ` + arms + `
}
`)
        Assert.Empty(scope_.Diagnostics)
        let tuple = Assert.IsType[TupleTypeSymbol](scope_.Variables.Single((v VariableSymbol) -> v.Name == "x").Type)
        Assert.Equal(2, tuple.Arity)
        let first = Assert.IsType[NullableTypeSymbol](tuple.ElementTypes[0])
        Assert.Equal(TypeSymbol.String, first.UnderlyingType)
        Assert.Equal("ISub", tuple.ElementTypes[1].Name)
    }

    @Theory
    @InlineData("case 0: (nil, A())\n case 1: (nil, B())\n default: (\"x\", A())")
    @InlineData("case 0: (\"x\", B())\n case 1: (nil, A())\n default: (nil, B())")
    func Switch_ThreeTupleArmsWithNilAndIncomparableInterfaces_RejectsAllOrdersWithGS0179(arms string) {
        let diagnostics = Bind(InterfaceHierarchy + `
func Pick(i int32) {
    let x = switch i {
        ` + arms + `
    }
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0179")
    }

    @Theory
    @InlineData("case 0: (a: 1, b: 2)\n default: (3, 4)", "a", "b")
    @InlineData("case 0: (3, 4)\n default: (a: 1, b: 2)", "a", "b")
    @InlineData("case 0: (a: 1, b: 2)\n default: (x: 3, y: 4)", nil, nil)
    @InlineData("case 0: (x: 3, y: 4)\n default: (a: 1, b: 2)", nil, nil)
    func Switch_NamedTuples_MergesNamesOrderIndependently(arms string, expectedFirst string?, expectedSecond string?) {
        let scope_ = BindGlobalScope(`
let i = 0
let x = switch i {
    ` + arms + `
}
`)
        Assert.Empty(scope_.Diagnostics)
        let tuple = Assert.IsType[TupleTypeSymbol](scope_.Variables.Single((v VariableSymbol) -> v.Name == "x").Type)
        Assert.Equal(2, tuple.Arity)
        if expectedFirst == nil && expectedSecond == nil {
            Assert.False(tuple.HasNames)
        } else {
            Assert.True(tuple.HasNames)
            Assert.Equal(expectedFirst, tuple.ElementNames[0])
            Assert.Equal(expectedSecond, tuple.ElementNames[1])
        }
    }

    @Theory
    @InlineData("case 0: throw System.Exception()\n case 1: 1\n default: int64(2)")
    @InlineData("case 0: 1\n case 1: throw System.Exception()\n default: int64(2)")
    @InlineData("case 0: int64(2)\n case 1: 1\n default: throw System.Exception()")
    func Switch_NeverArmWithWidening_AllPermutationsInferInt64(arms string) {
        let scope_ = BindGlobalScope(`
let i = 0
let x = switch i {
    ` + arms + `
}
`)
        Assert.Empty(scope_.Diagnostics)
        Assert.Equal(TypeSymbol.Int64, scope_.Variables.Single((v VariableSymbol) -> v.Name == "x").Type)
    }

    @Theory
    @InlineData("case 0: (m, 0)\n default: (d, 0)")
    @InlineData("case 0: (d, 0)\n default: (m, 0)")
    func Switch_EquivalentMapAndDictionaryTupleArms_PickCanonicalMapTupleInBothOrders(arms string) {
        let scope_ = BindGlobalScope(`
import System.Collections.Generic
let m = map[string, int32]{"a": 1}
let d = Dictionary[string, int32]()
let i = 0
let x = switch i {
    ` + arms + `
}
`)
        Assert.Empty(scope_.Diagnostics)
        let tuple = Assert.IsType[TupleTypeSymbol](scope_.Variables.Single((v VariableSymbol) -> v.Name == "x").Type)
        Assert.Equal(2, tuple.Arity)
        Assert.IsType[MapTypeSymbol](tuple.ElementTypes[0])
        Assert.Equal(TypeSymbol.Int32, tuple.ElementTypes[1])
    }

    @Theory
    @InlineData("case 0: a\n default: b")
    @InlineData("case 0: b\n default: a")
    func Switch_LambdasWithMatchingDefaultContracts_UnifyAndKeepDefaultInBothOrders(arms string) {
        let diagnostics = Bind(`
func Pick(i int32) int32 {
    let a = (x int32 = 1) -> x
    let b = (x int32 = 1) -> x + 1
    let f = switch i {
        ` + arms + `
    }
    return f() + f(5)
}
`)
        Assert.Empty(diagnostics)
    }

    @Theory
    @InlineData("case 0: (in n int32, x object) -> n + 1\n default: (in n int32, x string) -> n + x.Length")
    @InlineData("case 0: (in n int32, x string) -> n + x.Length\n default: (in n int32, x object) -> n + 1")
    func Switch_ContravariantRefLambdas_InferSoundNarrowerParameterInBothOrders(arms string) {
        let diagnostics = Bind(`
func Pick(i int32) int32 {
    let f = switch i {
        ` + arms + `
    }
    return f(4, "ef")
}
`)
        Assert.Empty(diagnostics)
    }

    @Theory
    @InlineData("case 0: (inner: (a: 1, b: 2), left: 3)\n default: (inner: (a: 4, b: 5), right: 6)")
    @InlineData("case 0: (inner: (a: 4, b: 5), right: 6)\n default: (inner: (a: 1, b: 2), left: 3)")
    func Switch_NestedNamedTuples_PreserveAgreeingNestedNamesInBothOrders(arms string) {
        let diagnostics = Bind(`
func Pick(i int32) int32 {
    let x = switch i {
        ` + arms + `
    }
    return x.inner.a + x.inner.b + x.Item2
}
`)
        Assert.Empty(diagnostics)
    }

    @Theory
    @InlineData("case 0: (1, int64(2))\n default: (int64(3), 4)")
    @InlineData("case 0: (int64(3), 4)\n default: (1, int64(2))")
    func Switch_NonNilTuplesWideningInOppositeSlots_JoinElementWiseInBothOrders(arms string) {
        let scope_ = BindGlobalScope(`
let i = 0
let x = switch i {
    ` + arms + `
}
`)
        Assert.Empty(scope_.Diagnostics)
        let tuple = Assert.IsType[TupleTypeSymbol](scope_.Variables.Single((v VariableSymbol) -> v.Name == "x").Type)
        Assert.Equal(2, tuple.Arity)
        Assert.Equal(TypeSymbol.Int64, tuple.ElementTypes[0])
        Assert.Equal(TypeSymbol.Int64, tuple.ElementTypes[1])
    }

    @Theory
    @InlineData("case 0: (x int32 = 0) -> (keep: x, left: 1)\n default: (x int32 = 0) -> (keep: x, right: 2)")
    @InlineData("case 0: (x int32 = 0) -> (keep: x, right: 2)\n default: (x int32 = 0) -> (keep: x, left: 1)")
    @InlineData(
        "case 0: (x int32 = 0) -> (keep: x, a: 1)\n case 1: (x int32 = 0) -> (keep: x, b: 2)\n default: (x int32 = 0) -> (keep: x, a: 3)"
    )
    @InlineData(
        "case 0: (x int32 = 0) -> (keep: x, b: 2)\n case 1: (x int32 = 0) -> (keep: x, a: 1)\n default: (x int32 = 0) -> (keep: x, a: 3)"
    )
    func Switch_EquivalentCallablesReturningNamedTuples_RestoreAgreeingTupleNamesInAllOrders(arms string) {
        let scope_ = BindGlobalScope(`
let i = 0
let f = switch i {
    ` + arms + `
}
let v = f().keep + f(5).Item2
`)
        Assert.Empty(scope_.Diagnostics)
        let fnType = Assert.IsType[FunctionTypeSymbol](
            scope_.Variables.Single((v VariableSymbol) -> v.Name == "f").Type
        )
        let retTuple = Assert.IsType[TupleTypeSymbol](fnType.ReturnType)
        Assert.True(retTuple.HasNames)
        Assert.Equal("keep", retTuple.ElementNames[0])
        Assert.Null(retTuple.ElementNames[1])
    }

    @Theory
    @InlineData("case 0: (a int32 = 1, b int32 = 2) -> a + b\n default: (b int32 = 1, a int32 = 2) -> a + b")
    @InlineData("case 0: (b int32 = 1, a int32 = 2) -> a + b\n default: (a int32 = 1, b int32 = 2) -> a + b")
    func Switch_EquivalentCallablesWithSwappedParameterNames_PreserveUniqueParameterListInBothOrders(arms string) {
        let diagnostics = Bind(`
func Pick(i int32) int32 {
    let f = switch i {
        ` + arms + `
    }
    return f(b: 3) + f(a: 4)
}
`)
        Assert.Empty(diagnostics)
    }

    @Theory
    @InlineData("switch i { case 0: Request(1)\n default: Response(2) }")
    @InlineData("switch i { case 0: Response(2)\n default: Request(1) }")
    @InlineData("if i == 0 { Request(1) } else { Response(2) }")
    @InlineData("if i == 0 { Response(2) } else { Request(1) }")
    @InlineData("i == 0 ? Request(1) : Response(2)")
    @InlineData("i == 0 ? Response(2) : Request(1)")
    func UntargetedSameShapeSiblingUnionCases_UnifyToTheUnion(expr string) {
        // Issue #6663: same-shaped sibling cases project into each other (ADR-0148), but the union keeps each value.
        let scope_ = BindGlobalScope(SiblingCases + `
let i = 0
let x = ` + expr + `
`)
        Assert.Empty(scope_.Diagnostics)
        Assert.Equal("Reply", scope_.Variables.Single((v VariableSymbol) -> v.Name == "x").Type.Name)
    }

    @Theory
    @InlineData("switch i { case 0: Request(1)\n default: Dto(2) }", "GS0179")
    @InlineData("switch i { case 0: Dto(2)\n default: Request(1) }", "GS0179")
    @InlineData("if i == 0 { Request(1) } else { Dto(2) }", "GS0263")
    @InlineData("if i == 0 { Dto(2) } else { Request(1) }", "GS0263")
    @InlineData("i == 0 ? Request(1) : Dto(2)", "GS0263")
    @InlineData("i == 0 ? Dto(2) : Request(1)", "GS0263")
    func UntargetedUnionCaseAndSameShapeUnrelatedClass_RejectsInBothOrders(expr string, id string) {
        // Issue #6663: mutual projections have no common type, so no arm order may pick one silently.
        let diagnostics = Bind(SiblingCases + `
func Pick(i int32) {
    let x = ` + expr + `
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == id)
    }

    @Theory
    @InlineData("switch i { case 0: Small(1)\n default: Big(2) }", "Wide")
    @InlineData("switch i { case 0: Big(2)\n default: Small(1) }", "Wide")
    @InlineData("if i == 0 { Small(1) } else { Big(2) }", "Wide")
    @InlineData("if i == 0 { Big(2) } else { Small(1) }", "Wide")
    @InlineData("i == 0 ? Small(1) : Big(2)", "Wide")
    @InlineData("i == 0 ? Big(2) : Small(1)", "Wide")
    @InlineData("switch i { case 0: (Request(1), 0)\n default: (Response(2), 0) }", "(Reply, int32)")
    @InlineData("switch i { case 0: (Response(2), 0)\n default: (Request(1), 0) }", "(Reply, int32)")
    @InlineData("if i == 0 { (Request(1), 0) } else { (Response(2), 0) }", "(Reply, int32)")
    @InlineData("if i == 0 { (Response(2), 0) } else { (Request(1), 0) }", "(Reply, int32)")
    @InlineData("i == 0 ? (Request(1), 0) : (Response(2), 0)", "(Reply, int32)")
    @InlineData("i == 0 ? (Response(2), 0) : (Request(1), 0)", "(Reply, int32)")
    @InlineData("switch i { case 0: Source(1, 2)\n default: Target(3) }", "Target")
    @InlineData("switch i { case 0: Target(3)\n default: Source(1, 2) }", "Target")
    @InlineData("if i == 0 { Source(1, 2) } else { Target(3) }", "Target")
    @InlineData("i == 0 ? Target(3) : Source(1, 2)", "Target")
    func UntargetedArms_RebuildOnlyThroughTheConversionBindingApplies(expr string, expected string) {
        // Issue #6663: a one-way projection (Small -> Big), a projection inside a tuple element, and an
        // implicit operator next to a projection all get the same answer in every form and arm order.
        let scope_ = BindGlobalScope(SiblingCases + `
let i = 0
let x = ` + expr + `
`)
        Assert.Empty(scope_.Diagnostics)
        let type = scope_.Variables.Single((v VariableSymbol) -> v.Name == "x").Type
        let actual = if type is TupleTypeSymbol tuple {
            "(" + string.Join(", ", tuple.ElementTypes.Select((t TypeSymbol) -> t.Name)) + ")"
        } else {
            type.Name
        }
        Assert.Equal(expected, actual)
    }

    @Theory
    @InlineData("switch i { case 0: Narrow(1)\n default: Broad(2) }", "GS0179")
    @InlineData("switch i { case 0: Broad(2)\n default: Narrow(1) }", "GS0179")
    @InlineData("if i == 0 { Narrow(1) } else { Broad(2) }", "GS0263")
    @InlineData("if i == 0 { Broad(2) } else { Narrow(1) }", "GS0263")
    @InlineData("i == 0 ? Narrow(1) : Broad(2)", "GS0263")
    @InlineData("i == 0 ? Broad(2) : Narrow(1)", "GS0263")
    func UntargetedArms_AmbiguousPreservingCandidates_DoNotFallBackToARebuild(expr string, id string) {
        // Issue #6663: ILhs and IRhs both keep each value but neither is best, so the projection to Broad
        // must not be chosen as a fallback.
        let diagnostics = Bind(SiblingCases + `
func Pick(i int32) {
    let x = ` + expr + `
}
`)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == id)
    }

    @Theory
    @InlineData("switch i { case 0: Narrow(1)\n default: Broad(2) }")
    @InlineData("if i == 0 { Narrow(1) } else { Broad(2) }")
    @InlineData("i == 0 ? Broad(2) : Narrow(1)")
    func TargetTypedArms_AmbiguousPreservingCandidates_UseTheTarget(expr string) {
        let scope_ = BindGlobalScope(SiblingCases + `
let i = 0
let x ILhs = ` + expr + `
`)
        Assert.Empty(scope_.Diagnostics)
        Assert.Equal("ILhs", scope_.Variables.Single((v VariableSymbol) -> v.Name == "x").Type.Name)
    }

    shared {
        private const SiblingCases string = `
enum Reply {
    Request(Value int32);
    Response(Value int32)
}
enum Wide {
    Small(Value int32);
    Big(Value int64)
}
data class Dto(Value int32)
interface ICommon { }
data class Target(Value int32) : ICommon
data class Source(Value int32, Extra int32) : ICommon {
    shared {
        public func operator implicit(s Source) Target -> Target(s.Value)
    }
}
interface ILhs { }
interface IRhs { }
data class Narrow(Value int32) : ILhs, IRhs
data class Broad(Value int64) : ILhs, IRhs
`

        private const InterfaceHierarchy string = `
interface ILeft { func Left() int32; }
interface IRight { func Right() int32; }
class A : ILeft, IRight {
    public func Left() int32 -> 1
    public func Right() int32 -> 2
}
class B : IRight, ILeft {
    public func Left() int32 -> 3
    public func Right() int32 -> 4
}

interface IRoot { func Root() int32; }
interface IDiamondLeft : IRoot { func DL() int32; }
interface IDiamondRight : IRoot { func DR() int32; }
class DiamondA : IDiamondLeft, IDiamondRight {
    public func Root() int32 -> 1
    public func DL() int32 -> 2
    public func DR() int32 -> 3
}
class DiamondB : IDiamondRight, IDiamondLeft {
    public func Root() int32 -> 4
    public func DL() int32 -> 5
    public func DR() int32 -> 6
}
class OnlyLeft : IDiamondLeft {
    public func Root() int32 -> 10
    public func DL() int32 -> 11
}
class OnlyRight : IDiamondRight {
    public func Root() int32 -> 20
    public func DR() int32 -> 21
}

interface IBase { func BaseM() int32; }
interface ISub : IBase { func SubM() int32; }
class BaseFirstSub : IBase, ISub {
    public func BaseM() int32 -> 1
    public func SubM() int32 -> 2
}
class SubOnly : ISub {
    public func BaseM() int32 -> 3
    public func SubM() int32 -> 4
}

interface ICommon { func Common() int32; }
open class Base1 : ICommon {
    public func Common() int32 -> 1
}
class DerivedFromBase1 : Base1 { }
open class Base2 : ICommon {
    public func Common() int32 -> 2
}
class DerivedFromBase2 : Base2 { }

open class SharedBase { }
class SharedBaseLeft : SharedBase, ILeft, IRight {
    public func Left() int32 -> 1
    public func Right() int32 -> 2
}
class SharedBaseRight : SharedBase, IRight, ILeft {
    public func Left() int32 -> 3
    public func Right() int32 -> 4
}
`

        private const ConversionTypes string = `
struct MutualA {
    public let V int32
    public init(v int32) { V = v }
    shared {
        public func operator implicit(a MutualA) MutualB -> MutualB(a.V)
    }
}
struct MutualB {
    public let V int32
    public init(v int32) { V = v }
    shared {
        public func operator implicit(b MutualB) MutualA -> MutualA(b.V)
    }
}
struct OneWaySrc {
    public let V int32
    public init(v int32) { V = v }
    shared {
        public func operator implicit(s OneWaySrc) OneWayDst -> OneWayDst(s.V)
    }
}
struct OneWayDst {
    public let V int32
    public init(v int32) { V = v }
}
`

        private func Bind(source string) ImmutableArray[Diagnostic] {
            let tree = SyntaxTree.Parse(SourceText.From(source))
            if tree.Diagnostics.Any() {
                return tree.Diagnostics
            }
            let globalScope = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
            if globalScope.Diagnostics.Any() {
                return globalScope.Diagnostics
            }
            let program = Binder.BindProgram(globalScope)
            return program.Diagnostics.ToImmutableArray()
        }

        private func BindGlobalScope(source string) BoundGlobalScope {
            let tree = SyntaxTree.Parse(SourceText.From(source))
            return Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
        }
    }
}
