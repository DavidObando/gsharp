// <copyright file="Issue6419ConcreteNullableRefToObjectTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Tests
import System
import System.Collections
import System.Collections.Generic
import System.Collections.Immutable
import Xunit

/// Issue #6419: concrete nullable reference types (`string?`, `object?`,
/// `Exception?`, `Action?`, `IEnumerable[int32]?`, `[]?string`) must not
/// implicitly convert to non-nullable `object`, `Delegate`, or `IEnumerable`.
open class Issue6419ConcreteNullableRefToObjectTests {
    @Fact
    func Classify_ConcreteNullableReferences_AreNotImplicitToNonNullReferenceTargets() {
        let nullableString = NullableTypeSymbol.Get(TypeSymbol.String)
        let nullableObject = NullableTypeSymbol.Get(TypeSymbol.Object)
        let nullableException = NullableTypeSymbol.Get(TypeSymbol.FromClrType(typeof(Exception)))
        let nullableList = NullableTypeSymbol.Get(TypeSymbol.FromClrType(typeof(List[string])))
        let nullableSlice = NullableTypeSymbol.Get(SliceTypeSymbol.Get(TypeSymbol.String))
        let nullableIntSlice = NullableTypeSymbol.Get(SliceTypeSymbol.Get(TypeSymbol.Int32))
        let nullableArrowFn = NullableTypeSymbol.Get(
            FunctionTypeSymbol.Get(ImmutableArray.Create(TypeSymbol.Int32), TypeSymbol.Int32)
        )
        let nullableReturningNullableStr = NullableTypeSymbol.Get(
            FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, nullableString)
        )
        let funcOfObject = TypeSymbol.FromClrType(typeof(Func[object]))
        let funcOfNullableObject = ImportedTypeSymbol.GetConstructed(
            typeof(Func[object]),
            typeof(Func[_]),
            ImmutableArray.Create[TypeSymbol](nullableObject)
        )
        let nullableTakingObject = NullableTypeSymbol.Get(
            FunctionTypeSymbol.Get(ImmutableArray.Create(TypeSymbol.Object), TypeSymbol.Void)
        )
        let actionOfNullableString = ImportedTypeSymbol.GetConstructed(
            typeof(Action[string]),
            typeof(Action[_]),
            ImmutableArray.Create[TypeSymbol](nullableString)
        )
        let nullableMixedFn = NullableTypeSymbol.Get(
            FunctionTypeSymbol.Get(ImmutableArray.Create(TypeSymbol.Object), nullableString)
        )
        let funcStringToString = TypeSymbol.FromClrType(typeof(Func[string, string]))
        let funcStringToNullableString = ImportedTypeSymbol.GetConstructed(
            typeof(Func[string, string]),
            typeof(Func[_, _]),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String, nullableString)
        )
        let funcOfString = TypeSymbol.FromClrType(typeof(Func[string]))
        let funcOfNullableString = ImportedTypeSymbol.GetConstructed(
            typeof(Func[string]),
            typeof(Func[_]),
            ImmutableArray.Create[TypeSymbol](nullableString)
        )
        let nullableFuncOfNullableString = NullableTypeSymbol.Get(funcOfNullableString)
        let funcObjectToNullableString = ImportedTypeSymbol.GetConstructed(
            typeof(Func[object, string]),
            typeof(Func[_, _]),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Object, nullableString)
        )
        let nullableFuncObjectToNullableString = NullableTypeSymbol.Get(funcObjectToNullableString)
        let rectOfString = RectangularArrayTypeSymbol.Get(TypeSymbol.String, 2)
        let rectOfNullableString = RectangularArrayTypeSymbol.Get(nullableString, 2)
        let nullableFuncRectString = NullableTypeSymbol.Get(
            ImportedTypeSymbol.GetConstructed(
                typeof(Func[[,]string]),
                typeof(Func[_]),
                ImmutableArray.Create[TypeSymbol](rectOfString)
            )
        )
        let funcRectNullableString = ImportedTypeSymbol.GetConstructed(
            typeof(Func[[,]string]),
            typeof(Func[_]),
            ImmutableArray.Create[TypeSymbol](rectOfNullableString)
        )
        let nullableNestedReturnFn = NullableTypeSymbol.Get(
            FunctionTypeSymbol.Get(ImmutableArray.Create(TypeSymbol.Object), funcOfNullableString)
        )
        let funcStringToFuncString = ImportedTypeSymbol.GetConstructed(
            typeof(Func[string, Func[string]]),
            typeof(Func[_, _]),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String, funcOfString)
        )
        let nullableNestedMixedFn = NullableTypeSymbol.Get(
            FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, funcObjectToNullableString)
        )
        let funcOfFuncStringToString = ImportedTypeSymbol.GetConstructed(
            typeof(Func[Func[string, string]]),
            typeof(Func[_]),
            ImmutableArray.Create[TypeSymbol](funcStringToString)
        )
        let nullableTakingFuncString = NullableTypeSymbol.Get(
            FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](funcOfString), TypeSymbol.Void)
        )
        let actionOfFuncNullableString = ImportedTypeSymbol.GetConstructed(
            typeof(Action[Func[string]]),
            typeof(Action[_]),
            ImmutableArray.Create[TypeSymbol](funcOfNullableString)
        )
        let enumOfNullableString = ImportedTypeSymbol.GetConstructed(
            typeof(IEnumerable[string]),
            typeof(IEnumerable[_]),
            ImmutableArray.Create[TypeSymbol](nullableString)
        )
        let enumOfString = TypeSymbol.FromClrType(typeof(IEnumerable[string]))
        let nullableReturningEnumNullableString = NullableTypeSymbol.Get(
            FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, enumOfNullableString)
        )
        let funcOfEnumString = ImportedTypeSymbol.GetConstructed(
            typeof(Func[IEnumerable[string]]),
            typeof(Func[_]),
            ImmutableArray.Create[TypeSymbol](enumOfString)
        )
        let listOfNullableString = ImportedTypeSymbol.GetConstructed(
            typeof(List[string]),
            typeof(List[_]),
            ImmutableArray.Create[TypeSymbol](nullableString)
        )
        let listOfString = TypeSymbol.FromClrType(typeof(List[string]))
        let nullableReturningListNullableString = NullableTypeSymbol.Get(
            FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, listOfNullableString)
        )
        let funcOfListString = ImportedTypeSymbol.GetConstructed(
            typeof(Func[List[string]]),
            typeof(Func[_]),
            ImmutableArray.Create[TypeSymbol](listOfString)
        )
        let cloneableType = TypeSymbol.FromClrType(typeof(ICloneable))
        let nullableAction = NullableTypeSymbol.Get(TypeSymbol.FromClrType(typeof(Action)))
        let delegateType = TypeSymbol.FromClrType(typeof(Delegate))
        let multicastType = TypeSymbol.FromClrType(typeof(MulticastDelegate))
        let nullableSeq = NullableTypeSymbol.Get(SequenceTypeSymbol.Get(TypeSymbol.Int32))
        let nullableGenericEnum = NullableTypeSymbol.Get(TypeSymbol.FromClrType(typeof(IEnumerable[int32])))
        let nonGenericEnum = TypeSymbol.FromClrType(typeof(IEnumerable))

        let stringToObject = Conversion.Classify(nullableString, TypeSymbol.Object)
        Assert.False(stringToObject.IsImplicit)
        Assert.True(stringToObject.IsExplicit)
        Assert.False(Conversion.ClassifyCore(nullableString, TypeSymbol.Object, false, false).Exists)

        let objectToObject = Conversion.Classify(nullableObject, TypeSymbol.Object)
        Assert.False(objectToObject.Exists)

        let exToObject = Conversion.Classify(nullableException, TypeSymbol.Object)
        Assert.False(exToObject.IsImplicit)
        Assert.True(exToObject.IsExplicit)

        let listToObject = Conversion.Classify(nullableList, TypeSymbol.Object)
        Assert.False(listToObject.IsImplicit)
        Assert.True(listToObject.IsExplicit)

        let sliceToObject = Conversion.Classify(nullableSlice, TypeSymbol.Object)
        Assert.False(sliceToObject.IsImplicit)
        Assert.True(sliceToObject.IsExplicit)
        Assert.False(Conversion.ClassifyCore(nullableSlice, TypeSymbol.Object, false, false).Exists)

        let intSliceToObject = Conversion.Classify(nullableIntSlice, TypeSymbol.Object)
        Assert.False(intSliceToObject.IsImplicit)
        Assert.True(intSliceToObject.IsExplicit)

        let arrowToObject = Conversion.Classify(nullableArrowFn, TypeSymbol.Object)
        Assert.False(arrowToObject.IsImplicit)
        Assert.True(arrowToObject.IsExplicit)

        let arrowToDelegate = Conversion.Classify(nullableArrowFn, delegateType)
        Assert.False(arrowToDelegate.IsImplicit)
        Assert.True(arrowToDelegate.IsExplicit)
        Assert.False(Conversion.ClassifyCore(nullableArrowFn, delegateType, false, false).Exists)

        let arrowToMulticast = Conversion.Classify(nullableArrowFn, multicastType)
        Assert.False(arrowToMulticast.IsImplicit)
        Assert.True(arrowToMulticast.IsExplicit)

        let erasingReturnToFuncObject = Conversion.Classify(nullableReturningNullableStr, funcOfObject)
        Assert.False(erasingReturnToFuncObject.Exists)

        let nominalReturnToFuncNullableObject = Conversion.Classify(nullableFuncOfNullableString, funcOfNullableObject)
        Assert.False(nominalReturnToFuncNullableObject.IsImplicit)
        Assert.True(nominalReturnToFuncNullableObject.IsExplicit)

        let erasingParamToActionNullableString = Conversion.Classify(nullableTakingObject, actionOfNullableString)
        Assert.False(erasingParamToActionNullableString.Exists)

        let mixedErasingReturn = Conversion.Classify(nullableMixedFn, funcStringToString)
        Assert.False(mixedErasingReturn.Exists)

        let nominalMixedPreserving = Conversion.Classify(nullableFuncObjectToNullableString, funcStringToNullableString)
        Assert.False(nominalMixedPreserving.IsImplicit)
        Assert.True(nominalMixedPreserving.IsExplicit)

        Assert.False(Conversion.Classify(nullableFuncRectString, funcRectNullableString).Exists)
        Assert.False(Conversion.HasCheckedReferenceConversion(nullableFuncRectString, funcRectNullableString))

        Assert.False(Conversion.Classify(nullableNestedReturnFn, funcStringToFuncString).Exists)
        Assert.False(Conversion.Classify(nullableNestedMixedFn, funcOfFuncStringToString).Exists)
        Assert.False(Conversion.Classify(nullableTakingFuncString, actionOfFuncNullableString).Exists)
        Assert.False(Conversion.HasCheckedReferenceConversion(nullableTakingFuncString, actionOfFuncNullableString))
        Assert.False(Conversion.Classify(nullableReturningEnumNullableString, funcOfEnumString).Exists)
        Assert.False(Conversion.Classify(nullableReturningListNullableString, funcOfListString).Exists)

        let arrowToCloneable = Conversion.Classify(nullableArrowFn, cloneableType)
        Assert.False(arrowToCloneable.IsImplicit)
        Assert.True(arrowToCloneable.IsExplicit)

        let actionToDelegate = Conversion.Classify(nullableAction, delegateType)
        Assert.False(actionToDelegate.IsImplicit)
        Assert.True(actionToDelegate.IsExplicit)

        let actionToMulticast = Conversion.Classify(nullableAction, multicastType)
        Assert.False(actionToMulticast.IsImplicit)
        Assert.True(actionToMulticast.IsExplicit)

        let seqToNonGeneric = Conversion.Classify(nullableSeq, nonGenericEnum)
        Assert.False(seqToNonGeneric.IsImplicit)
        Assert.True(seqToNonGeneric.IsExplicit)

        let genericEnumToNonGeneric = Conversion.Classify(nullableGenericEnum, nonGenericEnum)
        Assert.False(genericEnumToNonGeneric.IsImplicit)
        Assert.True(genericEnumToNonGeneric.IsExplicit)
    }

    @Fact
    func Classify_NullableTargetsPlatformTypesAndValueTypeBoxing_RemainImplicit() {
        let nullableString = NullableTypeSymbol.Get(TypeSymbol.String)
        let nullableObject = NullableTypeSymbol.Get(TypeSymbol.Object)
        let platformString = PlatformTypeSymbol.Get(TypeSymbol.String)
        let platformObject = PlatformTypeSymbol.Get(TypeSymbol.Object)
        let nullableInt = NullableTypeSymbol.Get(TypeSymbol.Int32)
        let sliceOfNullable = SliceTypeSymbol.Get(nullableString)
        let tupleWithNullable = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, nullableString))
        let nullableAction = NullableTypeSymbol.Get(TypeSymbol.FromClrType(typeof(Action)))
        let nullableDelegate = NullableTypeSymbol.Get(TypeSymbol.FromClrType(typeof(Delegate)))
        let nullableGenericEnum = NullableTypeSymbol.Get(TypeSymbol.FromClrType(typeof(IEnumerable[int32])))
        let nullableNonGenericEnum = NullableTypeSymbol.Get(TypeSymbol.FromClrType(typeof(IEnumerable)))

        Assert.True(Conversion.Classify(nullableString, nullableObject).IsImplicit)
        Assert.True(Conversion.Classify(nullableObject, nullableObject).IsIdentity)
        Assert.True(Conversion.Classify(TypeSymbol.String, TypeSymbol.Object).IsImplicit)

        let platformToObject = Conversion.Classify(platformString, TypeSymbol.Object)
        Assert.True(platformToObject.IsImplicit)
        Assert.True(platformToObject.RequiresPlatformNilCheck)

        let nullableToPlatformObject = Conversion.Classify(nullableString, platformObject)
        Assert.True(nullableToPlatformObject.IsImplicit)
        Assert.False(nullableToPlatformObject.RequiresPlatformNilCheck)

        Assert.True(Conversion.Classify(nullableInt, TypeSymbol.Object).IsImplicit)
        Assert.True(Conversion.Classify(nullableInt, nullableObject).IsImplicit)
        Assert.True(Conversion.Classify(sliceOfNullable, TypeSymbol.Object).IsImplicit)
        Assert.True(Conversion.Classify(tupleWithNullable, TypeSymbol.Object).IsImplicit)
        Assert.True(Conversion.Classify(nullableAction, nullableDelegate).IsImplicit)
        Assert.True(Conversion.Classify(nullableGenericEnum, nullableNonGenericEnum).IsImplicit)
    }

    @Fact
    func Binding_RejectsConcreteNullableReferenceToNonNullObjectDelegateAndEnumerable() {
        let assignSource = `package p
func Use(s string?) object {
    let o object = s
    return o
}
`
        AssertSingleError(assignSource, "GS0156", "s", assignSource.LastIndexOf("= s") + 2)

        let objSource = `package p
func Use(x object?) object -> x
`
        AssertSingleError(objSource, "GS0155", "x", objSource.LastIndexOf("-> x") + 3)

        let argSource = `package p
func Take(o object) int32 -> 1
func Use(s string?) int32 -> Take(s)
`
        AssertSingleError(argSource, "GS0154", "s", argSource.LastIndexOf("Take(s)") + 5)

        let delegateSource = `package p
import System
func Use(a Action?) Delegate -> a
`
        AssertSingleError(delegateSource, "GS0156", "a", delegateSource.LastIndexOf("-> a") + 3)

        let enumSource = `package p
import System.Collections
import System.Collections.Generic
func Use(xs IEnumerable[int32]?) IEnumerable -> xs
`
        AssertSingleError(enumSource, "GS0156", "xs", enumSource.LastIndexOf("-> xs") + 3)

        let sliceSource = `package p
func Use(xs []?string) object {
    let o object = xs
    return o
}
`
        AssertSingleError(sliceSource, "GS0156", "xs", sliceSource.LastIndexOf("= xs") + 2)

        let arrowDelegateSource = `package p
import System
func Use(f ((int32) -> int32)?) Delegate {
    let d Delegate = f
    return d
}
`
        AssertSingleError(arrowDelegateSource, "GS0156", "f", arrowDelegateSource.LastIndexOf("= f") + 2)

        let erasingReturnCastSource = `package p
import System
func Use(f (() -> string?)?) Func[object] -> cast[Func[object]](f)
`
        AssertSingleError(erasingReturnCastSource, "GS0155", "f", erasingReturnCastSource.LastIndexOf("(f)") + 1)

        let erasingParamCastSource = `package p
import System
func Use(a ((object) -> void)?) Action[string?] -> cast[Action[string?]](a)
`
        AssertSingleError(erasingParamCastSource, "GS0155", "a", erasingParamCastSource.LastIndexOf("(a)") + 1)

        let mixedErasingCastSource = `package p
import System
func Use(f ((object) -> string?)?) Func[string, string] -> cast[Func[string, string]](f)
`
        AssertSingleError(mixedErasingCastSource, "GS0155", "f", mixedErasingCastSource.LastIndexOf("(f)") + 1)

        let nestedReturnErasingSource = `package p
import System
func Use(f ((object) -> Func[string?])?) Func[string, Func[string]] -> cast[Func[string, Func[string]]](f)
`
        AssertSingleError(nestedReturnErasingSource, "GS0155", "f", nestedReturnErasingSource.LastIndexOf("(f)") + 1)

        let nestedMixedErasingSource = `package p
import System
func Use(f (() -> Func[object, string?])?) Func[Func[string, string]] -> cast[Func[Func[string, string]]](f)
`
        AssertSingleError(nestedMixedErasingSource, "GS0155", "f", nestedMixedErasingSource.LastIndexOf("(f)") + 1)

        let nestedContraErasingSource = `package p
import System
func Use(a ((Func[string]) -> void)?) Action[Func[string?]] -> cast[Action[Func[string?]]](a)
`
        AssertSingleError(nestedContraErasingSource, "GS0155", "a", nestedContraErasingSource.LastIndexOf("(a)") + 1)

        let nestedEnumErasingSource = `package p
import System
import System.Collections.Generic
func Use(f (() -> IEnumerable[string?])?) Func[IEnumerable[string]] -> cast[Func[IEnumerable[string]]](f)
`
        AssertSingleError(nestedEnumErasingSource, "GS0155", "f", nestedEnumErasingSource.LastIndexOf("(f)") + 1)

        let nestedListErasingSource = `package p
import System
import System.Collections.Generic
func Use(f (() -> List[string?])?) Func[List[string]] -> cast[Func[List[string]]](f)
`
        AssertSingleError(nestedListErasingSource, "GS0155", "f", nestedListErasingSource.LastIndexOf("(f)") + 1)

        let rectAliasSource = `package p
import System
func Use(f Func[[,]string]?) Func[[,]string?] -> cast[Func[[,]string?]](f)
`
        AssertSingleError(rectAliasSource, "GS0155", "f", rectAliasSource.LastIndexOf("(f)") + 1)

        let namedDelegateEraseSource = `package p
delegate D6419[T]() T;
func Use(f D6419[string?]?) D6419[string] -> cast[D6419[string]](f)
`
        AssertSingleError(namedDelegateEraseSource, "GS0155", "f", namedDelegateEraseSource.LastIndexOf("(f)") + 1)
    }

    @Fact
    func Binding_AcceptsExplicitRemediesNullableTargetsAndConstantPatterns() {
        let source = `package p
import System
import System.Collections
import System.Collections.Generic

class Outer6419[T] {
    public interface IView[out U] {
        func Read() U;
    }
}

func TakeObject(o object) int32 -> 1
func TakeNullableObject(o object?) int32 -> 1

// Nominal Func[T]? upcasts explicitly via IsNominalReferenceShape; non-nominal (() -> T)? stays rejected (#3843).
func LiftBounded[T List[string]](f Func[T]?) Func[IEnumerable[string]] -> cast[Func[IEnumerable[string]]](f)

func Valid(
    s string?,
    x object?,
    n int32?,
    a Action?,
    xs IEnumerable[int32]?,
    strs []?string,
    nums []?int32,
    f ((int32) -> int32)?,
    seq (sequence[int32])?,
    fnStr Func[string?]?,
    fnMixed Func[object, string?]?,
    fnTuple Func[object, IEnumerable[(int32, string)]]?,
    fnNestedIface Func[Outer6419[int32].IView[string]]?
) int32 {
    let o1 object? = s
    let o2 object = s!!
    let o3 object = cast[object](s)
    let o4 object = x!!
    let o5 object = n
    let o6 object = cast[object](strs)
    let o7 object = cast[object](nums)
    let o8 object = cast[object](f)
    let d1 Delegate? = a
    let d2 Delegate = cast[Delegate](f)
    let d3 MulticastDelegate = cast[MulticastDelegate](f)
    let d4 Func[object?] = cast[Func[object?]](fnStr)
    let d5 Func[string, string?] = cast[Func[string, string?]](fnMixed)
    let d6 Func[string, IEnumerable[(int32, string?)]] = cast[Func[string, IEnumerable[(int32, string?)]]](fnTuple)
    let d7 Func[Outer6419[int32].IView[object]] = cast[Func[Outer6419[int32].IView[object]]](fnNestedIface)
    let c1 ICloneable = cast[ICloneable](f)
    let e1 IEnumerable? = xs
    let e2 IEnumerable = cast[IEnumerable](seq)
    const NullText string? = nil
    let target object = "hi"
    let matchedNull = target is (cast[object?](nil))
    let matchedConst = target is (NullText)
    let a1 = TakeObject(s!!)
    let a2 = TakeNullableObject(s)
    return a1 + a2 + (if matchedNull || matchedConst || o1 == nil || o2 == nil || o3 == nil || o4 == nil || o5 == nil || o6 == nil || o7 == nil || o8 == nil || d1 == nil || d2 == nil || d3 == nil || d4 == nil || d5 == nil || d6 == nil || d7 == nil || c1 == nil || e1 == nil || e2 == nil { 0 } else { 1 })
}
`
        Assert.Empty(EmittedOracle.Evaluate([]string{source}, EmittedOracleOptions{IsLibrary: true}).Diagnostics)
    }

    shared {
        private func AssertSingleError(source string, expectedId string, expectedToken string, expectedStart int32) {
            let result = EmittedOracle.Evaluate([]string{source}, EmittedOracleOptions{IsLibrary: true})
            let diagnostic = Assert.Single(result.Diagnostics)
            Assert.Equal(expectedId, diagnostic.Id)
            Assert.Equal(expectedStart, diagnostic.Location.Span.Start)
            Assert.Equal(expectedToken, diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
        }
    }
}
