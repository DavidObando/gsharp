// <copyright file="Issue3394InlineOutTupleBindingTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import System.Collections.Immutable
import System.Linq
import System.Reflection
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import Xunit
import GSharp.Core.CodeAnalysis
import GSharp.Core.Tests
import System
import System.Collections.Generic

/// Issue #3394: inline out-var inference from a constructed generic receiver
/// preserves tuple element nullability.
open class Issue3394InlineOutTupleBindingTests {
    @Fact
    func SymbolicMethodInference_MapsImportedEnumerableInterface() {
        let compilation = Compilation(SyntaxTree.Parse(SourceText.From("package P\nclass Item {}")))
        let item = compilation.GlobalScope.Structs.Single((type StructSymbol) -> type.Name == "Item")
        let receiver = ImportedTypeSymbol.GetConstructed(
            typeof(ImmutableArray[object]),
            typeof(ImmutableArray[_]),
            ImmutableArray.Create[TypeSymbol](item)
        )
        let any = typeof(Enumerable)
            .GetMethods(BindingFlags.Public | BindingFlags.Static)
            .Single(
                (method MethodInfo) -> method.Name == "Any" &&
                    method.IsGenericMethodDefinition &&
                    method.GetParameters().Length == 2 &&
                    method.GetParameters()[1].ParameterType.IsGenericType
            )
        let closed = any.MakeGenericMethod(typeof(object))
        let inferred = MemberLookup.BuildSymbolicMethodTypeArgs(
            closed,
            default(ImmutableArray[TypeSymbol]),
            ImmutableArray.Create[TypeSymbol](receiver, TypeSymbol.Error)
        )
        Assert.Same(item, Assert.Single(inferred))
        let parameterType = Assert.IsType[ImportedTypeSymbol](
            ConversionClassifier.TrySubstituteParameterTypeFromMethodTypeArgs(closed, 1, inferred)
        )
        Assert.Same(item, parameterType.TypeArguments[0])
        Assert.True(MemberLookup.TryGetDelegateFunctionTypeFromSymbol(parameterType, out var functionType))
        Assert.Same(item, Assert.Single(functionType.ParameterTypes))
    }

    @Fact
    func PartialSymbolicMethodInference_UsesClosedTypeForUnresolvedSlot() {
        let compilation = Compilation(SyntaxTree.Parse(SourceText.From("package P\nclass Item {}")))
        let item = compilation.GlobalScope.Structs.Single((type StructSymbol) -> type.Name == "Item")
        let select_ = typeof(Enumerable)
            .GetMethods(BindingFlags.Public | BindingFlags.Static)
            .Single(
                (method MethodInfo) -> method.Name == "Select" &&
                    method.IsGenericMethodDefinition &&
                    method.GetParameters().Length == 2 &&
                    method.GetParameters()[1].ParameterType.GetGenericArguments().Length == 2
            )
            .MakeGenericMethod(typeof(object), typeof(Dictionary[string, string]))
        let parameterType = Assert.IsType[ImportedTypeSymbol](
            ConversionClassifier.TrySubstituteParameterTypeFromMethodTypeArgs(
                select_,
                1,
                ImmutableArray.Create[TypeSymbol?](item, TypeSymbol.Error)
            )
        )
        Assert.True(MemberLookup.TryGetDelegateFunctionTypeFromSymbol(parameterType, out var functionType))
        Assert.Same(item, Assert.Single(functionType.ParameterTypes))
        Assert.Equal(typeof(Dictionary[string, string]), functionType.ReturnType.ClrType)
    }

    @Fact
    func SymbolicMethodInference_MapsDictionaryEntry() {
        let compilation = Compilation(SyntaxTree.Parse(SourceText.From("package P\nclass Item {}")))
        let item = compilation.GlobalScope.Structs.Single((type StructSymbol) -> type.Name == "Item")
        let receiver = ImportedTypeSymbol.GetConstructed(
            typeof(Dictionary[object, int32]),
            typeof(System.Collections.Generic.Dictionary[_, _]),
            ImmutableArray.Create[TypeSymbol](item, TypeSymbol.Int32)
        )
        let entry = ImportedTypeSymbol.GetConstructed(
            typeof(KeyValuePair[object, int32]),
            typeof(System.Collections.Generic.KeyValuePair[_, _]),
            ImmutableArray.Create[TypeSymbol](item, TypeSymbol.Int32)
        )
        let selector = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](entry), TypeSymbol.Int32)
        let orderBy = typeof(Enumerable)
            .GetMethods(BindingFlags.Public | BindingFlags.Static)
            .Single(
                (method MethodInfo) -> method.Name == "OrderBy" &&
                    method.IsGenericMethodDefinition &&
                    method.GetParameters().Length == 2 &&
                    method.GetGenericArguments().Length == 2
            )
        let inferred = MemberLookup.BuildSymbolicMethodTypeArgs(
            orderBy.MakeGenericMethod(typeof(object), typeof(int32)),
            default(ImmutableArray[TypeSymbol]),
            ImmutableArray.Create[TypeSymbol](receiver, selector)
        )
        let inferredEntry = Assert.IsType[ImportedTypeSymbol](inferred[0])
        Assert.Same(item, inferredEntry.TypeArguments[0])
        Assert.Same(TypeSymbol.Int32, inferred[1])
    }

    @Fact
    func SymbolicMethodInference_FixesExactUpperAndDeferredBounds() {
        let sourceTypeParameter = TypeParameterSymbol("U", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let listObject = ImportedTypeSymbol.GetConstructed(
            typeof(List[object]),
            typeof(System.Collections.Generic.List[_]),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Object)
        )
        let listSourceType = ImportedTypeSymbol.GetConstructed(
            typeof(List[object]),
            typeof(System.Collections.Generic.List[_]),
            ImmutableArray.Create[TypeSymbol](sourceTypeParameter)
        )
        let invariant = NativeMetadataFixtures
            .GetType("GSharp.Core.Tests.CodeAnalysis.Binding.Issue3394InlineOutTupleBindingTests")
            .GetMethod("InvariantPair", BindingFlags.NonPublic | BindingFlags.Static)!!
        Assert.True(
            MemberLookup.IsSymbolicInferenceConflict(
                Assert.Single(
                    MemberLookup.InferSymbolicMethodTypeArguments(
                        invariant,
                        ImmutableArray.Create[TypeSymbol?](listObject, listSourceType)
                    )
                )
            )
        )
        let invariantParams = NativeMetadataFixtures
            .GetType("GSharp.Core.Tests.CodeAnalysis.Binding.Issue3394InlineOutTupleBindingTests")
            .GetMethod("InvariantParams", BindingFlags.NonPublic | BindingFlags.Static)!!
        Assert.True(
            MemberLookup.IsSymbolicInferenceConflict(
                Assert.Single(
                    MemberLookup.InferSymbolicMethodTypeArguments(
                        invariantParams,
                        ImmutableArray.Create[TypeSymbol?](listObject, listSourceType),
                        isExpanded: true
                    )
                )
            )
        )
        let byRef = NativeMetadataFixtures
            .GetType("GSharp.Core.Tests.CodeAnalysis.Binding.Issue3394InlineOutTupleBindingTests")
            .GetMethod("ByRefPair", BindingFlags.NonPublic | BindingFlags.Static)!!
        Assert.True(
            MemberLookup.IsSymbolicInferenceConflict(
                Assert.Single(
                    MemberLookup.InferSymbolicMethodTypeArguments(
                        byRef,
                        ImmutableArray.Create[TypeSymbol?](TypeSymbol.Object, sourceTypeParameter)
                    )
                )
            )
        )
        let direct = NativeMetadataFixtures
            .GetType("GSharp.Core.Tests.CodeAnalysis.Binding.Issue3394InlineOutTupleBindingTests")
            .GetMethod("DirectPair", BindingFlags.NonPublic | BindingFlags.Static)!!
        Assert.Same(
            sourceTypeParameter,
            Assert.Single(
                MemberLookup.InferSymbolicMethodTypeArguments(
                    direct,
                    ImmutableArray.Create[TypeSymbol?](sourceTypeParameter, TypeSymbol.Error)
                )
            )
        )
        let upper = NativeMetadataFixtures
            .GetType("GSharp.Core.Tests.CodeAnalysis.Binding.Issue3394InlineOutTupleBindingTests")
            .GetMethod("UpperPair", BindingFlags.NonPublic | BindingFlags.Static)!!
        let baseAction = TypeSymbol.FromClrType(
            typeof(System.Action[_]).MakeGenericType(
                NativeMetadataFixtures.GetType(
                    "GSharp.Core.Tests.CodeAnalysis.Binding.Issue3394InlineOutTupleBindingTests+InferenceBase"
                )
            )
        )
        let derivedAction = TypeSymbol.FromClrType(
            typeof(System.Action[_]).MakeGenericType(
                NativeMetadataFixtures.GetType(
                    "GSharp.Core.Tests.CodeAnalysis.Binding.Issue3394InlineOutTupleBindingTests+InferenceDerived"
                )
            )
        )
        Assert.Equal(
            NativeMetadataFixtures.GetType(
                "GSharp.Core.Tests.CodeAnalysis.Binding.Issue3394InlineOutTupleBindingTests+InferenceDerived"
            ),
            Assert
                .Single(
                    MemberLookup.InferSymbolicMethodTypeArguments(
                        upper,
                        ImmutableArray.Create[TypeSymbol?](baseAction, derivedAction)
                    )
                )!!
                .ClrType
        )
        Assert.Equal(
            NativeMetadataFixtures.GetType(
                "GSharp.Core.Tests.CodeAnalysis.Binding.Issue3394InlineOutTupleBindingTests+InferenceDerived"
            ),
            Assert
                .Single(
                    MemberLookup.InferSymbolicMethodTypeArguments(
                        upper,
                        ImmutableArray.Create[TypeSymbol?](derivedAction, baseAction)
                    )
                )!!
                .ClrType
        )
    }

    @Fact
    func ClrOverloadResolution_SelectManyAcceptsStructEnumerableLambdaReturn() {
        Assert.NotEqual(
            ClrOverloadResolution.ImplicitConversionKind.None,
            ClrOverloadResolution.ClassifyImplicit(typeof(IEnumerable[object]), typeof(ImmutableArray[object]))
        )
        let candidate = typeof(Enumerable)
            .GetMethods(BindingFlags.Public | BindingFlags.Static)
            .Single(
                (method MethodInfo) -> method.Name == "SelectMany" &&
                    method.IsGenericMethodDefinition &&
                    method.GetGenericArguments().Length == 2 &&
                    method.GetParameters().Length == 2 &&
                    method.GetParameters()[1].ParameterType.GetGenericArguments().Length == 2
            )
            .MakeGenericMethod(typeof(object), typeof(object))
        let result = ClrOverloadResolution.Resolve(
            []MethodInfo{candidate},
            []Type{typeof(ImmutableArray[object]), typeof((object) -> ImmutableArray[object])},
            functionLiteralArgumentCheck: (index int32) -> index == 1
        )
        Assert.Equal(ClrOverloadResolution.ResolutionOutcome.Resolved, result.Outcome)
    }

    @Fact
    func ConditionalExpression_UsesImportedImplicitConversion() {
        let result = EmittedOracle.Evaluate(`import System.Reflection.Metadata

let flag = true
let handle = if flag {
    default(EntityHandle)
} else {
    default(MethodDefinitionHandle)
}
handle.IsNil`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(true, result.Value)
    }

    @Fact
    func InlineOutVarsInShortCircuitCondition_AreVisibleInThenBody() {
        let result = EmittedOracle.Evaluate(`func tryRead(out left int32, out right int32) bool {
    left = 20
    right = 22
    return true
}

func read() int32 {
    if false {
        return -1
    } else if true && tryRead(out var left, out var right) {
        return left + right
    }
    return 0
}

read()`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(42, result.Value)
    }

    @Fact
    func BodyLocal_CanShadowReadOnlyParameter() {
        let result = EmittedOracle.Evaluate(`func change(value int32) int32 {
    var value = value
    value = 42
    return value
}

change(1)`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(42, result.Value)
    }

    @Fact
    func UserOverloadRanking_PrefersIdentityOverImplicitOperator() {
        let result = EmittedOracle.Evaluate(`open class Base {}
class Derived : Base {}
class Path {
    func operator implicit(value Base) Path -> Path()
}

func pick(value Base) int32 -> 1
func pick(value Path) int32 -> 2

pick(Derived())`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(1, result.Value)
    }

    @Fact
    func UserGenericInference_RecursesIntoImportedTupleArguments() {
        let result = EmittedOracle.Evaluate(`import System.Collections.Generic

enum Kind { None, Some }

func inner[T](values List[(T, Kind)]) T -> values[0].Item1
func outer[T](values List[(T, Kind)]) T -> inner(values)

let values = List[(int32, Kind)]()
values.Add((42, Kind.Some))
outer(values)`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(42, result.Value)
    }

    @Fact
    func NullCoalescingAssignment_AllowsClrDefaultNullReferenceSlot() {
        let result = EmittedOracle.Evaluate(`var values = [1]string
values[0] ??= "filled"
values[0]`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal("filled", result.Value)
    }

    @Fact
    func LinqOrderBy_PreservesSymbolicDictionaryEntryType() {
        let result = EmittedOracle.Evaluate(`import System.Collections.Generic
import System.Linq

class Item {}

func count(values Dictionary[Item, int32]) int32 {
    return values.OrderBy((pair KeyValuePair[Item, int32]) -> pair.Value).Count()
}

0`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
    }

    @Fact
    func QualifiedPrivateNestedTypeConstruction_BindsInsideContainingType() {
        let result = EmittedOracle.Evaluate(`class Rewriter {}

class Outer {
    private open class Rewriter {}

    shared {
        func make() object -> Outer.Rewriter()
    }
}

Outer.make()`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.NotNull(result.Value)
    }

    @Fact
    func QualifiedPrivateNestedTypeConstruction_AllowsTrailingInstanceCall() {
        let result = EmittedOracle.Evaluate(`class Rewriter {}

class Outer {
    private open class Rewriter {
        func value() int32 -> 42
    }

    shared {
        func make() int32 -> Outer.Rewriter().value()
    }
}

Outer.make()`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(42, result.Value)
    }

    @Fact
    func ImportedOptionalNullParameter_IsReferenceNullable() {
        let parameter = NativeMetadataFixtures
            .GetType("GSharp.Core.Tests.CodeAnalysis.Binding.Issue3394InlineOutTupleBindingTests+OptionalNullFixture")
            .GetMethod("Accept")!!
            .GetParameters()[0]
        Assert.IsType[NullableTypeSymbol](ClrNullability.GetParameterTypeSymbol(parameter))
    }

    @Fact
    func OpenOverride_RemainsOverridable() {
        let result = EmittedOracle.Evaluate(`open class Base {
    open func Value() int32 -> 1
}

open class Middle : Base {
    open override func Value() int32 -> 2
}

class Derived : Middle {
    override func Value() int32 -> 3
}

Derived().Value()`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(3, result.Value)
    }

    @Fact
    func NestedPrivateType_CanOverrideInheritedOpenMethod() {
        let result = EmittedOracle.Evaluate(`open class Base {
    open func Value() int32 -> 1
}

open class Middle : Base {}

class Outer {
    private class Derived : Middle {
        override func Value() int32 -> 3
    }

    shared {
        func Run() int32 -> Outer.Derived().Value()
    }
}

Outer.Run()`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(3, result.Value)
    }

    @Fact
    func NullableImportedGenericResult_PreservesSourceElementType() {
        let result = EmittedOracle.Evaluate(`import System.Collections.Immutable

class Item {}

let builder ImmutableArray[Item].Builder? = ImmutableArray.CreateBuilder[Item]()
let values = builder?.ToImmutable() ?? ImmutableArray[Item].Empty
values.Length`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(0, result.Value)
    }

    @Fact
    func ImportedOverloadRanking_UsesBetterUserDefinedConversionTarget() {
        let result = EmittedOracle.Evaluate(`import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

let handle = default(MethodDefinitionHandle)
MetadataTokens.GetToken(handle)`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(0x06000000, result.Value)
    }

    @Fact
    func NullAssertedImportedGenericReceivers_PreserveInstanceMethods() {
        let result = EmittedOracle.Evaluate(`import System.Collections.Generic
import System.Collections.Immutable

class Item {}

func check(name string) bool {
    let seen = HashSet[string]()
    seen!!.Add(name)

    let items = ImmutableArray.CreateBuilder[Item]()
    items!!.Add(Item())
    return seen.Count == 1 && items.Count == 1
}

check("x")`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(true, result.Value)
    }

    @Fact
    func NullAssertedListOfSourceType_PreservesAdd() {
        let result = EmittedOracle.Evaluate(`import System.Collections.Generic

class Item {}

let items = List[Item]()
items!!.Add(Item())
items.Count`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(1, result.Value)
    }

    @Fact
    func LinqWhere_PreservesNestedSymbolicTupleReceiver() {
        let result = EmittedOracle.Evaluate(`import System
import System.Collections.Generic
import System.Linq
import System.Reflection

class Resolver {
    enum Kind { None, Identity }

    shared {
        func isGeneric(method MethodBase) bool -> false

        func choose[T MethodBase](applicable List[(T, []Kind, []Type, []?int32, bool)]) int32 {
            let nonDominated = List[(T, []Kind, []Type, []?int32, bool)]()
            let direct = applicable.Where((w (T, []Kind, []Type, []?int32, bool)) -> w.Item1.GetParameters().Length > 0).ToList()
            var pool = if nonDominated.Count > 0 { nonDominated } else { applicable }
            let minParamCount = pool.Min((w (T, []Kind, []Type, []?int32, bool)) -> w.Item1.GetParameters().Length)
            let fewestParams = pool.Where((w (T, []Kind, []Type, []?int32, bool)) -> w.Item1.GetParameters().Length == minParamCount).ToList()
            let mostSpecific = pool.Where((w (T, []Kind, []Type, []?int32, bool)) -> pool.All((o (T, []Kind, []Type, []?int32, bool)) -> object.ReferenceEquals(w.Item1, o.Item1) || true)).ToList()
            let nonGeneric = pool.Where((w (T, []Kind, []Type, []?int32, bool)) -> !Resolver.isGeneric(w.Item1)).ToList()
            let mostConstrained = pool.Where((w (T, []Kind, []Type, []?int32, bool)) -> pool.All((o (T, []Kind, []Type, []?int32, bool)) -> object.ReferenceEquals(w.Item1, o.Item1) || true)).ToList()
            let selected = pool.Select((c (T, []Kind, []Type, []?int32, bool)) -> c.Item1).ToList()
            return direct.Count + fewestParams.Count + mostSpecific.Count + nonGeneric.Count + mostConstrained.Count + selected.Count
        }
    }
}

0`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
    }

    @Fact
    func OverloadedUserCall_PreservesOutRefKind() {
        let result = EmittedOracle.Evaluate(`import System
import System.Collections.Immutable
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Syntax

class C {
    func fill(
        sourceArguments GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax],
        sourceBound ImmutableArray[BoundExpression],
        parameterCount int32,
        parameterNameAt (int32) -> string,
        isOptionalAt ((int32) -> bool)?,
        calleeName string,
        out permutedSyntax []ExpressionSyntax?,
        out permutedBound ImmutableArray[BoundExpression]) bool {
        permutedSyntax = [parameterCount]ExpressionSyntax?
        permutedBound = sourceBound
        return true
    }

    func fill(
        sourceArguments GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax],
        sourceBound ImmutableArray[BoundExpression],
        parameterCount int32,
        parameterNameAt (int32) -> string,
        calleeName string,
        out permutedSyntax []ExpressionSyntax?,
        out permutedBound ImmutableArray[BoundExpression]) bool ->
        fill(sourceArguments, sourceBound, parameterCount, parameterNameAt, isOptionalAt: nil, calleeName, out permutedSyntax, out permutedBound)
}

42`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(42, result.Value)
    }

    @Fact
    func OverloadedUserCall_PreservesOutRefKindForUserGenericStruct() {
        let result = EmittedOracle.Evaluate(`struct Box[T] {}
class Item {}

class C {
    func fill(value int32, out result Box[Item]) {
        result = default(Box[Item])
    }

    func fill(out result Box[Item]) {
        fill(42, out result)
    }
}

0`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
    }

    @Fact
    func UserCall_PreservesOutRefKindForImportedGenericOfSourceType() {
        let result = EmittedOracle.Evaluate(`import System.Collections.Immutable

enum Kind { A }

class C {
    func inner(out value ImmutableArray[Kind]) bool {
        value = default(ImmutableArray[Kind])
        return true
    }
}

func run(c C, out value ImmutableArray[Kind]) bool -> c.inner(out value)

var value ImmutableArray[Kind] = default
run(C(), out value)`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(true, result.Value)
    }

    @Fact
    func ImportedStaticGenericByRef_PreservesSourceReferenceType() {
        let result = EmittedOracle.Evaluate(`import System.Threading

class Item {
    prop Value int32
}

let item = Item()
item.Value = 42
var source Item? = item
let value = Volatile.Read(&source)
var destination Item? = nil
Volatile.Write(&destination, value)
destination!!.Value`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(42, result.Value)
    }

    @Fact
    func GenericSourceEnumerable_ToImmutableArrayPreservesElementType() {
        let result = EmittedOracle.Evaluate(`import System.Collections
import System.Collections.Generic
import System.Collections.Immutable

class Item {}

class Items[T] : IEnumerable[T] {
    func GetEnumerator() IEnumerator[T] -> List[T]().GetEnumerator()
    private func GetEnumerator() IEnumerator -> GetEnumerator()
}

let items = Items[Item]()
let values ImmutableArray[Item] = items.ToImmutableArray()
values.Length`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(0, result.Value)
    }

    @Fact
    func UserGenericNestedImportedReturn_PreservesIterationElementType() {
        let result = EmittedOracle.Evaluate(`import System.Collections.Generic

open class Base {}
class Item : Base {}

func group[T Base](value T) List[List[T]] {
    let result = List[List[T]]()
    let items = List[T]()
    items.Add(value)
    result.Add(items)
    return result
}

var count = 0
for items in group(Item()) {
    let item Item = items[0]
    count += if item != nil { items.Count } else { 0 }
}
count`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(1, result.Value)
    }

    @Fact
    func ConcurrentDictionaryGetOrAdd_PrefersFactoryForGenericSliceValue() {
        const Source = `import System.Collections.Concurrent

open class Item {}
class Value : Item {}

class Cache[T Item] {
    shared {
        let Values ConcurrentDictionary[(string, int32), []T] =
            ConcurrentDictionary[(string, int32), []T]()
    }
}

func get[T Item]() []T ->
    Cache[T].Values.GetOrAdd(("items", 0), (key (string, int32)) -> [0]T)

get[Value]().Length`
        let result = EmittedOracle.Evaluate(Source)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(0, result.Value)
    }

    @Fact
    func ConcurrentDictionaryGetOrAdd_SubstitutesConcreteMethodTypeArgument() {
        let result = EmittedOracle.Evaluate(`import System
import System.Collections.Concurrent

class Item {}

func create(type_ Type, name string) Item -> Item()

let cache = ConcurrentDictionary[Type, Item]()
cache.GetOrAdd(typeof(Item), create, "consumer").GetType().Name`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal("Item", result.Value)
    }

    @Fact
    func SliceReferenceElementNullability_IsInvariant() {
        let rejected = EmittedOracle.Evaluate(`class Item {}

let values = [1]Item
let nullableValues []Item? = values
nullableValues.Length`)
        let error = Assert.Single(rejected.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal("GS0155", error.Id)

        let covariant = EmittedOracle.Evaluate(`import System.Collections.Generic
import System.Linq

class Item {}

let values = [1]Item
let view IEnumerable[Item?] = values
view.Count()`)
        Assert.Empty(covariant.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(1, covariant.Value)
    }

    @Fact
    func ConstructorOverload_RejectsSiblingForShorterCandidate() {
        let result = EmittedOracle.Evaluate(`open class Owner {}
class StructOwner : Owner {}
class InterfaceOwner : Owner {}

class Symbol {
    init(receiver StructOwner?) {}
    init(receiver Owner?, isOpen bool = false, isOverride bool = false) {}
}

Symbol(receiver: InterfaceOwner())
42`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(42, result.Value)
    }

    @Fact
    func ConstructorOverload_IgnoresInaccessiblePrivateCandidate() {
        let result = EmittedOracle.Evaluate(`open class Expression {}
class Variable : Expression {}

class Assignment {
    init(receiver Variable?) {}
    private init(receiver Expression) {}
}

Assignment(nil)
42`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(42, result.Value)
    }

    @Fact
    func ImportedClassConstraint_ExposesInstanceProperties() {
        let result = EmittedOracle.Evaluate(`import System
import System.Reflection

func name[T MemberInfo](member T) string -> member.Name

let property = typeof(string).GetProperty("Length")!!
name(property)`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal("Length", result.Value)
    }

    @Fact
    func CrossFileAttributeUse_BindsBeforeExplicitBaseDeclaration() {
        let result = EmittedOracle.Evaluate([]string{`package P
@Note
class C {}`, `package P
import System
@AttributeUsage(AttributeTargets.Class)
class NoteAttribute : Attribute {}`})
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
    }

    @Fact
    func ImmutableArrayCreate_PassesThroughSourceTypeSlice() {
        let result = EmittedOracle.Evaluate(`import System.Collections.Immutable

class Item {}

func build(values []Item?) ImmutableArray[Item?] ->
    ImmutableArray.Create(values)

0`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
    }

    @Fact
    func ClrOverloadResolution_PrefersNormalParamsArrayShape() {
        let candidates = typeof(ImmutableArray)
            .GetMethods(BindingFlags.Public | BindingFlags.Static)
            .Where((method MethodInfo) -> method.Name == "Create" && method.IsGenericMethodDefinition)
            .ToArray()
        let paramsCandidate = candidates.Single(
            (method MethodInfo) -> method.GetParameters() is [var parameter] &&
                parameter.ParameterType.IsArray &&
                ClrOverloadResolution.IsParamsArrayParameter(parameter)
        )
        let paramsOnly = ClrOverloadResolution.Resolve([]MethodInfo{paramsCandidate}, []Type{typeof([]object)})
        Assert.Equal(ClrOverloadResolution.ResolutionOutcome.Resolved, paramsOnly.Outcome)
        let result = ClrOverloadResolution.Resolve(candidates, []Type{typeof([]object)})
        Assert.Equal(ClrOverloadResolution.ResolutionOutcome.Resolved, result.Outcome)
        Assert.False(result.IsExpanded)
        Assert.True(
            ClrOverloadResolution.IsParamsArrayParameter(Assert.Single(result.Best!!.GetParameters())),
            ClrOverloadResolution.FormatMethodSignature(result.Best!!)
        )
    }

    @Fact
    func LinqMethodGroup_PreservesSameCompilationElementType() {
        let result = EmittedOracle.Evaluate(`import System.Collections.Immutable
import System.Linq

class Item {
    shared {
        func Keep(value Item) bool -> true
    }
}

let values ImmutableArray[Item] = ImmutableArray.Create(Item())
values.Any(Item.Keep)`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(true, result.Value)
    }

    @Fact
    func LinqSelectMany_PreservesSameCompilationSourceAndResultTypes() {
        let result = EmittedOracle.Evaluate(`import System.Collections.Immutable
import System.Linq

class Node {}
class Root {
    prop Members ImmutableArray[Node] { get; init; }
}
class Tree {
    prop Root Root { get; init; }
}

func count(trees ImmutableArray[Tree]) int32 {
    return trees.SelectMany((tree Tree) -> tree.Root.Members).Count()
}

0`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(0, result.Value)
    }

    @Fact
    func DictionaryTryGetValue_PreservesNullableTupleElements() {
        let result = EmittedOracle.Evaluate(`import System.Collections.Generic
import System.Reflection.Metadata

var direct (MethodDefinitionHandle?, MethodDefinitionHandle?) = default
let directMissing = direct.Item1 == nil
var values = Dictionary[string, (MethodDefinitionHandle?, MethodDefinitionHandle?)]()
let found = values.TryGetValue("missing", out var handles)
let missing = !found || handles.Item1 == nil
directMissing && missing`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(true, result.Value)
    }

    @Fact
    func DictionaryTryGetValue_PreservesSourceTupleKeyAndImportedValue() {
        let result = EmittedOracle.Evaluate(`import System.Collections.Generic
import System.Reflection.Metadata

class Item {}

let values = Dictionary[(Item, EntityHandle), EntityHandle]()
let found = values.TryGetValue((Item(), default(EntityHandle)), out var handle)
!found && handle.IsNil`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.Equal(true, result.Value)
    }

    @Fact
    func NullableReferenceParameter_ImplementsSymbolicClrInterfaceSlot() {
        let result = EmittedOracle.Evaluate(`import System

class Item : IEquatable[Item] {
    func Equals(other Item?) bool -> other != nil
}

0`)
        Assert.Empty(result.Diagnostics.Where((d Diagnostic) -> d.IsError))
    }
}
