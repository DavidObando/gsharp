// <copyright file="Issue5144ConversionHandleBackedTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.Tests
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Text
import System.Text.RegularExpressions
import System.Threading
import Xunit

/// ADR-0209 PR 6e-i (#5144): source-level regression guard and handle-backed (`ClrType == nil`)
/// behavioral tests for `Conversion`, `ConversionClassifier`, `RefCapabilities`, and
/// `UnionTypeOperations`.
open class Issue5144ConversionHandleBackedTests {
    // -------------------------------------------------------------------------
    // 1. Source-level `.ClrType` regression guard across all migrated files
    // -------------------------------------------------------------------------

    @Fact
    func No_ClrType_References_In_Migrated_6ei_Binding_Files() {
        let offenders = List[string]()
        let targets = []string{
            "src/Core/CodeAnalysis/Binding/RefCapabilities",
            "src/Core/CodeAnalysis/Binding/UnionTypeOperations",
            "src/Core/CodeAnalysis/Binding/Conversion",
            "src/Core/CodeAnalysis/Binding/ConversionClassifier",
            "src/Core/CodeAnalysis/Binding/ConversionMetadataHelpers"
        }
        for rel in targets {
            let fullPath = TestSource.SourcePath(rel)
            Assert.True(File.Exists(fullPath), "Expected source file not found: $fullPath")
            ScanFile(fullPath, offenders)
        }
        if offenders.Count > 0 {
            let sb = StringBuilder()
            sb.AppendLine(
                "ADR-0209 PR 6e-i regression: found ${offenders.Count} `.ClrType` reference(s) in migrated binding files:"
            )
            for offender in offenders {
                sb.AppendLine("  $offender")
            }
            Assert.Fail(sb.ToString())
        }
    }

    // -------------------------------------------------------------------------
    // 2. Conversion.Classify: inheritance, interfaces, generic variance,
    //    and non-generic IEnumerable on handle-backed symbols
    // -------------------------------------------------------------------------

    @Fact
    func Conversion_HandleBacked_Inheritance_Interfaces_And_GenericVariance() {
        let libBytes = EmitLibraryBytes(
            "package DemoConv\n" +
                "public interface IBase {}\n" +
                "public open class Animal : IBase {}\n" +
                "public class Dog : Animal {}\n" +
                "public class Cat : Animal {}\n" +
                "public class SealedOther {}\n",
            "DemoConvLib"
        )
        let set = BuildImageSetWithLibraries([][]uint8{libBytes})
        let demoModule = set.FindModule("DemoConvLib")!!
        let iBase = RequireType(demoModule, "DemoConv.IBase")
        let animal = RequireType(demoModule, "DemoConv.Animal")
        let dog = RequireType(demoModule, "DemoConv.Dog")
        let cat = RequireType(demoModule, "DemoConv.Cat")
        let sealedOther = RequireType(demoModule, "DemoConv.SealedOther")

        let iEnumerableDef = RequireWellKnown(set, "System.Collections.Generic.IEnumerable`1")
        let iEnumerableNonGen = RequireWellKnown(set, "System.Collections.IEnumerable")
        let iListDef = RequireWellKnown(set, "System.Collections.Generic.IList`1")
        let listDef = RequireWellKnown(set, "System.Collections.Generic.List`1")
        let actionDef = RequireWellKnown(set, "System.Action`1")
        let objMeta = RequireWellKnown(set, "System.Object")

        Assert.Null(iBase.ClrType)
        Assert.Null(animal.ClrType)
        Assert.Null(dog.ClrType)
        Assert.Null(iEnumerableDef.ClrType)

        // Inheritance & checked downcasts
        Assert.True(Conversion.Classify(dog, animal).IsImplicit)
        Assert.True(Conversion.Classify(dog, iBase).IsImplicit)
        Assert.True(Conversion.Classify(dog, objMeta).IsImplicit)
        Assert.True(Conversion.Classify(dog, TypeSymbol.Object).IsImplicit)
        let downcast = Conversion.Classify(animal, dog)
        Assert.True(downcast.Exists && downcast.IsExplicit)
        Assert.False(Conversion.Classify(dog, cat).Exists)
        Assert.False(Conversion.Classify(sealedOther, iBase).Exists)

        // Covariant IEnumerable<Dog> -> IEnumerable<Animal> & IEnumerable<T> -> IEnumerable
        let enumDog = set.GetConstructed(iEnumerableDef, ImmutableArray.Create[TypeSymbol](dog))
        let enumAnimal = set.GetConstructed(iEnumerableDef, ImmutableArray.Create[TypeSymbol](animal))
        let listDog = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](dog))
        let iListDog = set.GetConstructed(iListDef, ImmutableArray.Create[TypeSymbol](dog))
        let iListAnimal = set.GetConstructed(iListDef, ImmutableArray.Create[TypeSymbol](animal))
        let actionAnimal = set.GetConstructed(actionDef, ImmutableArray.Create[TypeSymbol](animal))
        let actionDog = set.GetConstructed(actionDef, ImmutableArray.Create[TypeSymbol](dog))

        Assert.Null(enumDog.ClrType)
        Assert.Null(actionAnimal.ClrType)

        Assert.True(Conversion.Classify(enumDog, enumAnimal).IsImplicit)
        Assert.False(Conversion.Classify(enumAnimal, enumDog).IsImplicit)
        Assert.True(Conversion.Classify(enumDog, iEnumerableNonGen).IsImplicit)
        Assert.True(Conversion.Classify(listDog, iListDog).IsImplicit)
        Assert.True(Conversion.Classify(listDog, enumAnimal).IsImplicit)

        // Invariant IList<Dog> -> IList<Animal> is NOT implicit
        Assert.False(Conversion.Classify(iListDog, iListAnimal).IsImplicit)

        // Contravariant Action<Animal> -> Action<Dog> is implicit, reverse is not
        Assert.True(Conversion.Classify(actionAnimal, actionDog).IsImplicit)
        Assert.False(Conversion.Classify(actionDog, actionAnimal).IsImplicit)
    }

    // -------------------------------------------------------------------------
    // 3. Conversion.Classify: arrays, array covariance, and #4321 inner-nullability
    //    invariance on handle-backed symbols
    // -------------------------------------------------------------------------

    @Fact
    func Conversion_HandleBacked_Arrays_And_InnerNullabilityInvariance() {
        let libBytes = EmitLibraryBytes(
            "package DemoArr\n" + "public open class Base {}\n" + "public class Derived : Base {}\n",
            "DemoArrLib"
        )
        let set = BuildImageSetWithLibraries([][]uint8{libBytes})
        let demoModule = set.FindModule("DemoArrLib")!!
        let baseType = RequireType(demoModule, "DemoArr.Base")
        let derivedType = RequireType(demoModule, "DemoArr.Derived")
        let stringMeta = RequireWellKnown(set, "System.String")
        let iEnumerableDef = RequireWellKnown(set, "System.Collections.Generic.IEnumerable`1")
        let iListDef = RequireWellKnown(set, "System.Collections.Generic.IList`1")
        let listDef = RequireWellKnown(set, "System.Collections.Generic.List`1")
        let arrayBase = RequireWellKnown(set, "System.Array")

        let nullableString = NullableTypeSymbol.Get(TypeSymbol.String)
        let nullableStringMeta = NullableTypeSymbol.Get(stringMeta)
        let sliceStr = SliceTypeSymbol.Get(TypeSymbol.String)
        let sliceNullableStr = SliceTypeSymbol.Get(nullableString)
        let metaArrStr = set.GetArray(stringMeta)
        let metaArrNullableStr = set.GetArray(nullableStringMeta)
        let metaArrDerived = set.GetArray(derivedType)
        let metaArrBase = set.GetArray(baseType)
        let metaNonVecInt = set.GetNonVectorArray(TypeSymbol.Int32)
        let metaVecInt = set.GetArray(TypeSymbol.Int32)

        Assert.Null(metaArrStr.ClrType)
        Assert.Null(metaArrDerived.ClrType)
        Assert.Null(metaNonVecInt.ClrType)

        // #4321: []string -> []string? and handle-backed T[] -> T?[] MUST be rejected
        Assert.False(Conversion.Classify(sliceStr, sliceNullableStr).Exists)
        Assert.False(Conversion.Classify(metaArrStr, metaArrNullableStr).Exists)
        Assert.False(Conversion.Classify(sliceStr, metaArrNullableStr).Exists)

        // Exact-element slice <-> handle-backed SZ-array is implicit; T[] vs T[*] is rejected
        Assert.True(Conversion.Classify(sliceStr, metaArrStr).IsImplicit)
        Assert.True(Conversion.Classify(metaArrStr, sliceStr).IsImplicit)
        Assert.False(Conversion.Classify(metaVecInt, metaNonVecInt).Exists)
        Assert.False(Conversion.Classify(metaNonVecInt, metaVecInt).Exists)

        // Array covariance: Derived[] -> Base[] is explicit-only, while Derived[] -> IEnumerable<Base> is implicit
        let arrCov = Conversion.Classify(metaArrDerived, metaArrBase)
        Assert.True(arrCov.Exists && arrCov.IsExplicit)
        let enumBase = set.GetConstructed(iEnumerableDef, ImmutableArray.Create[TypeSymbol](baseType))
        let iListBase = set.GetConstructed(iListDef, ImmutableArray.Create[TypeSymbol](baseType))
        Assert.True(Conversion.Classify(metaArrDerived, enumBase).IsImplicit)
        Assert.True(Conversion.Classify(metaArrDerived, arrayBase).IsImplicit)
        Assert.False(Conversion.Classify(metaArrDerived, iListBase).IsImplicit)

        // #4321 on handle-backed constructed generics:
        // List<string> -> List<string?> is rejected (invariant), IEnumerable<string> -> IEnumerable<string?> is implicit (covariant)
        let listStr = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](stringMeta))
        let listNullableStr = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](nullableStringMeta))
        let enumStr = set.GetConstructed(iEnumerableDef, ImmutableArray.Create[TypeSymbol](stringMeta))
        let enumNullableStr = set.GetConstructed(iEnumerableDef, ImmutableArray.Create[TypeSymbol](nullableStringMeta))

        Assert.False(Conversion.Classify(listStr, listNullableStr).IsImplicit)
        Assert.False(Conversion.Classify(listStr, listNullableStr).Exists)
        Assert.True(Conversion.Classify(enumStr, enumNullableStr).IsImplicit)
        Assert.False(Conversion.Classify(enumNullableStr, enumStr).IsImplicit)
    }

    // -------------------------------------------------------------------------
    // 4. Conversion.Classify: value-type boxing/unboxing, Nullable<V> lifting,
    //    custom modifiers (modreq/modopt), and enums on handle-backed symbols
    // -------------------------------------------------------------------------

    @Fact
    func Conversion_HandleBacked_ValueTypes_NullableLifting_Modifiers_And_Enums() {
        let libBytes = EmitLibraryBytes(
            "package DemoVal\n" +
                "public struct Point {\n" +
                "    public var X int32\n" +
                "}\n" +
                "public enum Color {\n" +
                "    Red = 1,\n" +
                "    Green = 2\n" +
                "}\n" +
                "public enum Kind {\n" +
                "    A = 0,\n" +
                "    B = 1\n" +
                "}\n",
            "DemoValLib"
        )
        let set = BuildImageSetWithLibraries([][]uint8{libBytes})
        let demoModule = set.FindModule("DemoValLib")!!
        let point = RequireType(demoModule, "DemoVal.Point")
        let color = RequireType(demoModule, "DemoVal.Color")
        let kind = RequireType(demoModule, "DemoVal.Kind")

        let int32Meta = RequireWellKnown(set, "System.Int32")
        let int64Meta = RequireWellKnown(set, "System.Int64")
        let objMeta = RequireWellKnown(set, "System.Object")
        let valueTypeBase = RequireWellKnown(set, "System.ValueType")
        let enumBase = RequireWellKnown(set, "System.Enum")
        let nullableDef = RequireWellKnown(set, "System.Nullable`1")
        let kvpDef = RequireWellKnown(set, "System.Collections.Generic.KeyValuePair`2")
        let stringMeta = RequireWellKnown(set, "System.String")
        let iComparable = RequireWellKnown(set, "System.IComparable")
        let isVolatile = RequireWellKnown(set, "System.Runtime.CompilerServices.IsVolatile")

        Assert.Null(point.ClrType)
        Assert.Null(color.ClrType)
        Assert.Null(int32Meta.ClrType)

        // Handle-backed primitive identity & numeric widening
        Assert.True(Conversion.Classify(int32Meta, TypeSymbol.Int32).IsIdentity)
        Assert.True(Conversion.Classify(int32Meta, int64Meta).IsImplicit)
        let narrow = Conversion.Classify(int64Meta, int32Meta)
        Assert.True(narrow.Exists && narrow.IsExplicit)

        // Boxing & unboxing
        Assert.True(Conversion.Classify(point, objMeta).IsImplicit)
        Assert.True(Conversion.Classify(point, valueTypeBase).IsImplicit)
        Assert.True(Conversion.Classify(objMeta, point).IsExplicit)
        Assert.True(Conversion.Classify(valueTypeBase, point).IsExplicit)
        Assert.True(Conversion.Classify(int32Meta, iComparable).IsImplicit)
        Assert.True(Conversion.Classify(iComparable, int32Meta).IsExplicit)

        // Handle-backed Nullable<V> lifting & unwrapping
        let nullableInt32 = set.GetConstructed(nullableDef, ImmutableArray.Create[TypeSymbol](int32Meta))
        let nullableInt64 = set.GetConstructed(nullableDef, ImmutableArray.Create[TypeSymbol](int64Meta))
        let gsharpNullableInt32 = NullableTypeSymbol.Get(TypeSymbol.Int32)
        Assert.Null(nullableInt32.ClrType)
        Assert.True(Conversion.Classify(int32Meta, nullableInt32).IsImplicit)
        Assert.True(Conversion.Classify(nullableInt32, gsharpNullableInt32).IsIdentity)
        Assert.True(Conversion.Classify(nullableInt32, nullableInt64).IsImplicit)
        let narrowNullable = Conversion.Classify(nullableInt64, nullableInt32)
        Assert.True(narrowNullable.Exists && narrowNullable.IsExplicit)
        Assert.True(Conversion.Classify(nullableInt32, objMeta).IsImplicit)
        Assert.True(Conversion.Classify(objMeta, nullableInt32).IsExplicit)

        // Custom modifier unwrapping while preserving Nullable<V> and #4321 inner nullability
        let modReq = ImmutableArray.Create(MetadataCustomModifier(isVolatile, isRequired: true))
        let modNullableInt32 = set.GetModified(nullableInt32, modReq)
        Assert.Null(modNullableInt32.ClrType)
        Assert.True(Conversion.Classify(modNullableInt32, gsharpNullableInt32).IsIdentity)
        Assert.False(Conversion.Classify(modNullableInt32, int32Meta).IsImplicit)

        let kvpStrInt = set.GetConstructed(kvpDef, ImmutableArray.Create[TypeSymbol](stringMeta, int32Meta))
        let kvpNullStrInt = set.GetConstructed(
            kvpDef,
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringMeta), int32Meta)
        )
        let modKvpStrInt = set.GetModified(kvpStrInt, modReq)
        Assert.True(Conversion.Classify(modKvpStrInt, kvpStrInt).IsIdentity)
        Assert.False(Conversion.Classify(modKvpStrInt, kvpNullStrInt).Exists)

        // Handle-backed enums
        Assert.True(Conversion.Classify(color, enumBase).IsImplicit)
        Assert.True(Conversion.Classify(enumBase, color).IsExplicit)
        Assert.False(Conversion.Classify(enumBase, point).Exists)
        Assert.True(Conversion.Classify(color, int32Meta).IsExplicit)
        Assert.True(Conversion.Classify(int32Meta, color).IsExplicit)
        Assert.True(Conversion.Classify(color, kind).IsExplicit)
    }

    // -------------------------------------------------------------------------
    // 5. Cross-assembly homonym non-equivalence (`A::N.Widget` vs `B::N.Widget`)
    // -------------------------------------------------------------------------

    @Fact
    func Conversion_HandleBacked_CrossAssemblyHomonyms_AreNotEquivalent() {
        let asmA = EmitLibraryBytes("package N\npublic class Widget {}\n", "HomonymAsmA")
        let asmB = EmitLibraryBytes("package N\npublic class Widget {}\n", "HomonymAsmB")
        let set = BuildImageSetWithLibraries([][]uint8{asmA, asmB})
        let modA = set.FindModule("HomonymAsmA")!!
        let modB = set.FindModule("HomonymAsmB")!!
        let widgetA = RequireType(modA, "N.Widget")
        let widgetB = RequireType(modB, "N.Widget")
        let listDef = RequireWellKnown(set, "System.Collections.Generic.List`1")
        let iListDef = RequireWellKnown(set, "System.Collections.Generic.IList`1")
        let isVolatile = RequireWellKnown(set, "System.Runtime.CompilerServices.IsVolatile")
        let modReq = ImmutableArray.Create(MetadataCustomModifier(isVolatile, isRequired: true))
        let listA = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](widgetA))
        let listB = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](widgetB))
        let iListA = set.GetConstructed(iListDef, ImmutableArray.Create[TypeSymbol](widgetA))
        let iListB = set.GetConstructed(iListDef, ImmutableArray.Create[TypeSymbol](widgetB))
        let modWidgetA = set.GetModified(widgetA, modReq)

        Assert.Null(widgetA.ClrType)
        Assert.Null(widgetB.ClrType)
        Assert.NotEqual(
            modA.Reader.GetGuid(modA.Reader.GetModuleDefinition().Mvid),
            modB.Reader.GetGuid(modB.Reader.GetModuleDefinition().Mvid)
        )

        Assert.True(Conversion.Classify(widgetA, widgetA).IsIdentity)
        Assert.True(Conversion.Classify(modWidgetA, widgetA).IsIdentity)
        Assert.False(Conversion.Classify(modWidgetA, widgetB).Exists)
        Assert.False(Conversion.Classify(widgetA, widgetB).Exists)
        Assert.False(Conversion.Classify(widgetB, widgetA).Exists)
        Assert.False(Conversion.Classify(listA, listB).Exists)
        Assert.True(Conversion.Classify(listA, iListA).IsImplicit)
        Assert.False(Conversion.Classify(listA, iListB).IsImplicit)
        Assert.False(UnionTypeOperations.IsSameUnionCarrier(widgetA, widgetB))
        Assert.True(UnionTypeOperations.IsSameUnionCarrier(widgetA, widgetA))
        Assert.False(ConversionClassifier.IsSameSymbolicType(listA, listB))
        Assert.True(ConversionClassifier.IsSameSymbolicType(listA, listA))
    }

    // -------------------------------------------------------------------------
    // 6. User-defined `op_Implicit` / `op_Explicit` on handle-backed types
    //    including Span<T>/ReadOnlySpan<T>/ReadOnlyMemory<T> and source structs
    //    via CompilationImportContext
    // -------------------------------------------------------------------------

    @Fact
    func ConversionClassifier_HandleBacked_UserDefinedOperators_And_SpanOverSourceStruct() {
        let libBytes = EmitLibraryBytes(
            "package DemoOps\n" +
                "public struct Meter {\n" +
                "    public let Value int32\n" +
                "    public init(value int32) {\n" +
                "        Value = value\n" +
                "    }\n" +
                "}\n" +
                "public func operator implicit (v int32) Meter -> Meter(v)\n" +
                "public func operator explicit (m Meter) int32 -> m.Value\n" +
                "public class StrictTarget {}\n" +
                "public func operator implicit (text string) StrictTarget -> StrictTarget()\n",
            "DemoOpsLib"
        )
        let set = BuildImageSetWithLibraries([][]uint8{libBytes})
        let demoModule = set.FindModule("DemoOpsLib")!!
        let meter = RequireType(demoModule, "DemoOps.Meter")
        let strictTarget = RequireType(demoModule, "DemoOps.StrictTarget")
        let spanDef = RequireWellKnown(set, "System.Span`1")
        let roSpanDef = RequireWellKnown(set, "System.ReadOnlySpan`1")
        let roMemoryDef = RequireWellKnown(set, "System.ReadOnlyMemory`1")
        let charMeta = RequireWellKnown(set, "System.Char")
        let stringMeta = RequireWellKnown(set, "System.String")

        Assert.Null(meter.ClrType)
        Assert.Null(strictTarget.ClrType)
        Assert.Null(spanDef.ClrType)

        // Synthetic handle-backed op_Implicit & op_Explicit (never loaded in AppDomain!)
        Assert.True(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(TypeSymbol.Int32, meter))
        Assert.False(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(meter, TypeSymbol.Int32))
        Assert.True(ConversionClassifier.HasUserDefinedConversionForTypes(meter, TypeSymbol.Int32, allowExplicit: true))

        // Nullability-contract rejection on handle-backed op_Implicit(string -> StrictTarget)
        let nullableString = NullableTypeSymbol.Get(TypeSymbol.String)
        Assert.True(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(TypeSymbol.String, strictTarget))
        Assert.False(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(nullableString, strictTarget))
        Assert.True(
            ConversionClassifier.IsUserDefinedImplicitConversionNullabilityRejection(nullableString, strictTarget)
        )

        // BCL Span<T> -> ReadOnlySpan<T>, string -> ReadOnlySpan<char>, []T -> ReadOnlyMemory<T>
        // over a same-compilation source struct via CompilationImportContext!
        using let localResolver = ReferenceResolver.Default()
        let localProgram = BindProgram(
            "package LocalSrc\npublic struct LocalPayload { public var V int32 }\n",
            localResolver
        )
        let localSourceStruct = localProgram.Structs.Single((s StructSymbol) -> s.Name == "LocalPayload")
        let importCtx = CompilationImportContext(set)
        let spanLocal = importCtx.GetConstructed(spanDef, ImmutableArray.Create[TypeSymbol](localSourceStruct))
        let roSpanLocal = importCtx.GetConstructed(roSpanDef, ImmutableArray.Create[TypeSymbol](localSourceStruct))
        let roMemLocal = importCtx.GetConstructed(roMemoryDef, ImmutableArray.Create[TypeSymbol](localSourceStruct))
        let sliceLocal = SliceTypeSymbol.Get(localSourceStruct)
        let roSpanChar = set.GetConstructed(roSpanDef, ImmutableArray.Create[TypeSymbol](charMeta))

        Assert.Null(spanLocal.ClrType)
        Assert.Null(roSpanLocal.ClrType)
        Assert.Null(roMemLocal.ClrType)
        Assert.Null(roSpanChar.ClrType)

        Assert.True(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(spanLocal, roSpanLocal))
        Assert.False(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(roSpanLocal, spanLocal))
        Assert.True(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(sliceLocal, roSpanLocal))
        Assert.True(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(sliceLocal, roMemLocal))
        Assert.True(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(stringMeta, roSpanChar))
    }

    // -------------------------------------------------------------------------
    // 7. RefCapabilities: handle-backed ref structs, readonly structs, and
    //    byref-like referent / ref-field escape queries
    // -------------------------------------------------------------------------

    @Fact
    func RefCapabilities_HandleBacked_RefStructs_ReadOnlyStructs_And_EscapeQueries() {
        let libBytes = EmitLibraryBytes(
            "package DemoRef\n" +
                "import System\n" +
                "import System.Runtime.CompilerServices\n" +
                "public ref struct ScalarOnlyRefStruct {\n" +
                "    public var Count int32\n" +
                "}\n" +
                "public ref struct SpanHoldingRefStruct {\n" +
                "    public var Data Span[int32]\n" +
                "}\n" +
                "@IsReadOnly\n" +
                "public struct ImmutablePair {\n" +
                "    public let A int32\n" +
                "    public init(a int32) { A = a }\n" +
                "}\n" +
                "public struct MutablePair {\n" +
                "    public var A int32\n" +
                "}\n",
            "DemoRefLib"
        )
        let set = BuildImageSetWithLibraries([][]uint8{libBytes})
        let demoModule = set.FindModule("DemoRefLib")!!
        let scalarRef = RequireType(demoModule, "DemoRef.ScalarOnlyRefStruct")
        let spanHoldingRef = RequireType(demoModule, "DemoRef.SpanHoldingRefStruct")
        let readonlyStruct = RequireType(demoModule, "DemoRef.ImmutablePair")
        let mutableStruct = RequireType(demoModule, "DemoRef.MutablePair")
        let spanDef = RequireWellKnown(set, "System.Span`1")
        let roSpanDef = RequireWellKnown(set, "System.ReadOnlySpan`1")
        let spanInt = set.GetConstructed(spanDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let roSpanInt = set.GetConstructed(roSpanDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))

        Assert.Null(scalarRef.ClrType)
        Assert.Null(spanHoldingRef.ClrType)
        Assert.Null(readonlyStruct.ClrType)
        Assert.Null(spanInt.ClrType)
        Assert.Null(roSpanInt.ClrType)

        Assert.True(TypeSymbol.IsByRefLike(scalarRef))
        Assert.True(TypeSymbol.IsByRefLike(spanHoldingRef))
        Assert.True(TypeSymbol.IsByRefLike(spanInt))
        Assert.True(TypeSymbol.IsByRefLike(roSpanInt))
        Assert.False(TypeSymbol.IsByRefLike(readonlyStruct))

        // Retargetable referent tracking over handle-backed ref struct fields
        Assert.False(RefCapabilities.CanHoldRetargetableReferent(scalarRef))
        Assert.True(RefCapabilities.CanHoldRetargetableReferent(spanHoldingRef))
        Assert.True(RefCapabilities.CanHoldRetargetableReferent(spanInt))
        Assert.True(RefCapabilities.CanHoldRetargetableReferent(roSpanInt))

        // IsReadOnlyType over handle-backed readonly structs (System.Span<T> is also `readonly ref struct` in .NET)
        Assert.True(RefCapabilities.IsReadOnlyType(readonlyStruct))
        Assert.True(RefCapabilities.IsReadOnlyType(roSpanInt))
        Assert.True(RefCapabilities.IsReadOnlyType(spanInt))
        Assert.False(RefCapabilities.IsReadOnlyType(mutableStruct))
        Assert.False(RefCapabilities.IsReadOnlyType(scalarRef))

        // MayContainByRefLikeRefField over handle-backed ref structs without ref-to-ref-struct fields
        Assert.False(RefCapabilities.MayContainByRefLikeRefField(scalarRef))
        Assert.False(RefCapabilities.MayContainByRefLikeRefField(spanInt))
    }

    // -------------------------------------------------------------------------
    // 8. UnionTypeOperations & ConversionClassifier handle-backed delegates /
    //    value-type / constant comparison helpers
    // -------------------------------------------------------------------------

    @Fact
    func UnionTypeOperations_And_ConversionClassifier_HandleBacked_Queries() {
        let libBytes = EmitLibraryBytes(
            "package DemoMisc\n" +
                "public struct PlainStruct {\n" +
                "    public var X int32\n" +
                "}\n" +
                "public class PlainClass {}\n" +
                "public enum Status {\n" +
                "    Ok = 0,\n" +
                "    Err = 1\n" +
                "}\n" +
                "public delegate RefCallback(in a int32, ref b int32, out c int32) int32;\n",
            "DemoMiscLib"
        )
        let set = BuildImageSetWithLibraries([][]uint8{libBytes})
        let demoModule = set.FindModule("DemoMiscLib")!!
        let plainStruct = RequireType(demoModule, "DemoMisc.PlainStruct")
        let plainClass = RequireType(demoModule, "DemoMisc.PlainClass")
        let statusEnum = RequireType(demoModule, "DemoMisc.Status")
        let refCallback = RequireType(demoModule, "DemoMisc.RefCallback")
        let int32Meta = RequireWellKnown(set, "System.Int32")
        let stringMeta = RequireWellKnown(set, "System.String")
        let decimalMeta = RequireWellKnown(set, "System.Decimal")
        let nullableDef = RequireWellKnown(set, "System.Nullable`1")
        let nullableInt32 = set.GetConstructed(nullableDef, ImmutableArray.Create[TypeSymbol](int32Meta))

        Assert.Null(plainStruct.ClrType)
        Assert.Null(plainClass.ClrType)
        Assert.Null(statusEnum.ClrType)
        Assert.Null(refCallback.ClrType)

        // UnionTypeOperations.SupportsDirectConstantComparison & IsValueTypeCase
        Assert.True(UnionTypeOperations.SupportsDirectConstantComparison(int32Meta))
        Assert.True(UnionTypeOperations.SupportsDirectConstantComparison(stringMeta))
        Assert.True(UnionTypeOperations.SupportsDirectConstantComparison(decimalMeta))
        Assert.True(UnionTypeOperations.SupportsDirectConstantComparison(statusEnum))
        Assert.False(UnionTypeOperations.SupportsDirectConstantComparison(plainStruct))
        Assert.False(UnionTypeOperations.SupportsDirectConstantComparison(nullableInt32))
        Assert.False(UnionTypeOperations.SupportsDirectConstantComparison(NullableTypeSymbol.Get(stringMeta)))

        Assert.True(UnionTypeOperations.IsValueTypeCase(plainStruct))
        Assert.True(UnionTypeOperations.IsValueTypeCase(statusEnum))
        Assert.True(UnionTypeOperations.IsValueTypeCase(nullableInt32))
        Assert.False(UnionTypeOperations.IsValueTypeCase(plainClass))
        Assert.False(UnionTypeOperations.IsValueTypeCase(NullableTypeSymbol.Get(plainClass)))

        // ConversionClassifier.GetMethodGroupTargetRefKinds on handle-backed delegate
        let refKinds = ConversionClassifier.GetMethodGroupTargetRefKinds(refCallback, 3, out var retRefKind)
        Assert.Equal(3, refKinds.Length)
        Assert.Equal(RefKind.In, refKinds[0])
        Assert.Equal(RefKind.Ref, refKinds[1])
        Assert.Equal(RefKind.Out, refKinds[2])
        Assert.Equal(RefKind.None, retRefKind)
    }

    // -------------------------------------------------------------------------
    // 9. Round-1 CI + Copilot review regressions: cycle-safe TryGetOwnerImageSet,
    //    nullable constructed generic rejection, SpecialName, exact operator
    //    slot matching, open generic operator bridge, lifted value/ref conversions,
    //    [In] ref delegate flags, nested generic specializations, and
    //    [return: NotNullIfNotNull] handle-backed operator narrowing
    // -------------------------------------------------------------------------

    @Fact
    func TryGetOwnerImageSet_And_Classify_AreCycleSafe_OnSelfReferentialGenericStruct() {
        using let resolver = ReferenceResolver.Default()
        let source = "package Cycle5144\n" +
            "import System\n" +
            "public class CycleNode : IComparable[CycleNode] {\n" +
            "    public func CompareTo(other CycleNode?) int32 -> 0\n" +
            "}\n"
        let program = BindProgram(source, resolver)
        let cycleNode = program.Structs.Single((s StructSymbol) -> s.Name == "CycleNode")

        Assert.False(ConversionMetadataHelpers.TryGetOwnerImageSet(cycleNode, out _))
        Assert.False(ConversionMetadataHelpers.ContainsOpenGenericParameters(cycleNode))
        Assert.True(Conversion.Classify(cycleNode, TypeSymbol.Object).IsImplicit)
    }

    @Fact
    func VariadicCarrier_StripsOnlyTopLevelNullability() {
        let set = BuildImageSetWithLibraries([][]uint8{})
        let listDef = RequireWellKnown(set, "System.Collections.Generic.List`1")
        let stringMeta = RequireWellKnown(set, "System.String")
        let element = NullableTypeSymbol.Get(stringMeta)
        let list = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](element))
        for carrier in[]TypeSymbol{NullableTypeSymbol.Get(list), PlatformTypeSymbol.Get(list)} {
            Assert.Equal(VariadicCarriers.CarrierKind.List, VariadicCarriers.GetCarrierKind(carrier))
            Assert.Same(element, VariadicCarriers.GetElementType(carrier))
        }
    }

    @Fact
    func Conversion_HandleBacked_NullableConstructedGeneric_RejectedForNonNullTarget() {
        let set = BuildImageSetWithLibraries([][]uint8{})
        let listDef = RequireWellKnown(set, "System.Collections.Generic.List`1")
        let iEnumDef = RequireWellKnown(set, "System.Collections.Generic.IEnumerable`1")
        let int32Meta = RequireWellKnown(set, "System.Int32")
        let listInt = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](int32Meta))
        let iEnumInt = set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](int32Meta))
        let nullableListInt = NullableTypeSymbol.Get(listInt)

        Assert.Null(listInt.ClrType)
        Assert.False(Conversion.Classify(nullableListInt, listInt).IsImplicit)
        Assert.False(Conversion.Classify(nullableListInt, iEnumInt).IsImplicit)
        Assert.True(Conversion.Classify(nullableListInt, NullableTypeSymbol.Get(listInt)).IsIdentity)
        Assert.True(Conversion.Classify(nullableListInt, NullableTypeSymbol.Get(iEnumInt)).IsImplicit)
    }

    @Fact
    func MetadataParameterRefKind_PreservesRawModifiersAfterSubstitution() {
        let set = BuildImageSetWithLibraries([][]uint8{})
        let inAttribute = RequireWellKnown(set, "System.Runtime.InteropServices.InAttribute")
        let byRefInt = ByRefTypeSymbol.Get(TypeSymbol.Int32)
        let requiredIn = MetadataModifiedTypeSymbol(
            byRefInt,
            ImmutableArray.Create(MetadataCustomModifier(inAttribute, true))
        )
        let rawParameter = MetadataParameter("value", 0, requiredIn, ParameterAttributes.None)
        Assert.Equal(RefKind.In, DeclarationBinderHandleQueries.GetMetadataParameterRefKind(rawParameter, byRefInt))
        let requiresLocation = RequireWellKnown(set, "System.Runtime.CompilerServices.RequiresLocationAttribute")
        let dualMarker = MetadataModifiedTypeSymbol(
            byRefInt,
            ImmutableArray.Create(
                MetadataCustomModifier(inAttribute, true),
                MetadataCustomModifier(requiresLocation, false)
            )
        )
        let readonlyParameter = MetadataParameter("value", 0, dualMarker, ParameterAttributes.In)
        Assert.Equal(
            RefKind.RefReadOnly,
            DeclarationBinderHandleQueries.GetMetadataParameterRefKind(readonlyParameter, byRefInt)
        )
        let plainParameter = MetadataParameter("value", 0, byRefInt, ParameterAttributes.In)
        Assert.Equal(
            RefKind.RefReadOnly,
            DeclarationBinderHandleQueries.GetMetadataParameterRefKind(plainParameter, dualMarker)
        )
    }

    @Fact
    func ConversionMetadataHelpers_ReviewRegressions_Operators_Lifting_Delegates_And_NotNullIfNotNull() {
        let libBytes = EmitLibraryBytes(
            "package DemoReview\n" +
                "import System.Diagnostics.CodeAnalysis\n" +
                "import System.Runtime.InteropServices\n" +
                "public struct OrdinaryMethodHolder {\n" +
                "    shared {\n" +
                "        public func op_Implicit(v int32) OrdinaryMethodHolder -> OrdinaryMethodHolder{}\n" +
                "    }\n" +
                "}\n" +
                "public struct FloatMeter {\n" +
                "    public let Value float64\n" +
                "    public init(value float64) { Value = value }\n" +
                "}\n" +
                "public func operator implicit (v float64) FloatMeter -> FloatMeter(v)\n" +
                "public struct Token {\n" +
                "    public let Id int32\n" +
                "    public init(id int32) { Id = id }\n" +
                "}\n" +
                "public class Box {\n" +
                "    public let Id int32\n" +
                "    public init(id int32) { Id = id }\n" +
                "}\n" +
                "public func operator implicit (t Token) int32 -> t.Id\n" +
                "public func operator implicit (t Token) Box -> Box(t.Id)\n" +
                "public struct GenericBox[T] {\n" +
                "    public let Value T\n" +
                "    public init(value T) { Value = value }\n" +
                "}\n" +
                "public func operator implicit (v T) GenericBox[T] -> GenericBox[T](v)\n" +
                "public class TagName {\n" +
                "    public let Name string\n" +
                "    public init(name string) { Name = name }\n" +
                "}\n" +
                "@return: NotNullIfNotNull(\"text\")\n" +
                "public func operator implicit (text string?) TagName? -> if text != nil { TagName(text!!) } else { nil }\n",
            "DemoReviewLib"
        )
        let set = BuildImageSetWithLibraries([][]uint8{libBytes})
        let demoModule = set.FindModule("DemoReviewLib")!!
        let ordinaryHolder = RequireType(demoModule, "DemoReview.OrdinaryMethodHolder")
        let floatMeter = RequireType(demoModule, "DemoReview.FloatMeter")
        let token = RequireType(demoModule, "DemoReview.Token")
        let box = RequireType(demoModule, "DemoReview.Box")
        let genericBoxDef = RequireType(demoModule, "DemoReview.GenericBox`1")
        let tagName = RequireType(demoModule, "DemoReview.TagName")
        let spanDef = RequireWellKnown(set, "System.Span`1")
        let roSpanDef = RequireWellKnown(set, "System.ReadOnlySpan`1")

        // Finding 2 (PRRT_kwDOCzQNb87Dc_OM): ordinary method named `op_Implicit` without SpecialName is rejected.
        Assert.False(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(TypeSymbol.Int32, ordinaryHolder))

        // Finding 3 (PRRT_kwDOCzQNb87Dc_OR): op_Implicit(float64) -> FloatMeter accepts float64, rejects int32.
        Assert.True(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(TypeSymbol.Float64, floatMeter))
        Assert.False(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(TypeSymbol.Int32, floatMeter))

        // Finding 4 (PRRT_kwDOCzQNb87Dc_OY): open generic operator bridge preserves symbolic type arguments.
        using let sampleResolver = SampleReferences.CreateResolver()
        let localProgram = BindProgram(
            "package LocalBridge\npublic struct LocalPayload { public var V int32 }\n",
            sampleResolver
        )
        let localSourceStruct = localProgram.Structs.Single((s StructSymbol) -> s.Name == "LocalPayload")
        let importCtx = CompilationImportContext(set)
        let spanLocal = importCtx.GetConstructed(spanDef, ImmutableArray.Create[TypeSymbol](localSourceStruct))
        let roSpanLocal = importCtx.GetConstructed(roSpanDef, ImmutableArray.Create[TypeSymbol](localSourceStruct))
        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                spanLocal,
                roSpanLocal,
                allowExplicit: false,
                out var spanRes
            )
        )
        Assert.True(
            ConversionMetadataHelpers.TryBridgeMetadataMethodToReflection(
                spanRes.OwnerType,
                spanRes.Method,
                sampleResolver,
                out var bridgedMethod
            )
        )
        Assert.True(bridgedMethod.DeclaringType!!.IsGenericTypeDefinition)
        Assert.True(
            BoundClrConversionCallExpression.CanApplyImplicitClrConversion(spanLocal, roSpanLocal, bridgedMethod)
        )

        // Finding 5 (PRRT_kwDOCzQNb87Dc_Od): NullableTypeSymbol.Get(metadataStruct) is recognized as handle-backed,
        // enabling lifted Token? -> int32?.
        let nullableToken = NullableTypeSymbol.Get(token)
        let nullableInt32 = NullableTypeSymbol.Get(TypeSymbol.Int32)
        Assert.True(ConversionMetadataHelpers.IsHandleBackedType(nullableToken))
        Assert.True(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(nullableToken, nullableInt32))

        // Marshal direction on a ref parameter must not make its storage readonly.
        // A genuine in parameter and a virtual ref readonly delegate slot retain their distinct kinds.
        using let csharpInRefFixture = CSharpFixture(
            "using System.Runtime.InteropServices;\n" +
                "namespace N5144InRef {\n" +
                "    public delegate int InAttrRefDel([In] ref int a, ref int b, out int c, in int d, ref readonly int e);\n" +
                "}\n",
            assemblyName: "InAttrRefDel5144"
        )
        using let handleMode = MetadataModel.Override(MetadataModelMode.Handles)
        using let inRefResolver = ReferenceResolver.WithReferences([]string{csharpInRefFixture.AssemblyPath})
        let inRefSet = inRefResolver.ImageSet!!
        let inRefModule = inRefSet.FindModule("InAttrRefDel5144")!!
        let inAttrRefDel = RequireType(inRefModule, "N5144InRef.InAttrRefDel")
        Assert.Null(inAttrRefDel.ClrType)
        Assert.True(inAttrRefDel.Kinds.IsDelegate)
        let delRefKinds = ConversionClassifier.GetMethodGroupTargetRefKinds(inAttrRefDel, 5, out _)
        Assert.Equal(RefKind.Ref, delRefKinds[0])
        Assert.Equal(RefKind.Ref, delRefKinds[1])
        Assert.Equal(RefKind.Out, delRefKinds[2])
        Assert.Equal(RefKind.In, delRefKinds[3])
        Assert.Equal(RefKind.RefReadOnly, delRefKinds[4])
        let liveParams = csharpInRefFixture.Load().GetType("N5144InRef.InAttrRefDel")!!.GetMethod(
            "Invoke"
        )!!.GetParameters()
        Assert.True(liveParams[0].IsIn)
        Assert.Empty(liveParams[0].GetRequiredCustomModifiers())
        Assert.DoesNotContain(
            liveParams[0].GetCustomAttributesData(),
            (attribute CustomAttributeData) -> attribute.AttributeType.FullName ==
            "System.Runtime.CompilerServices.IsReadOnlyAttribute"
        )
        for var i = 0; i < liveParams.Length; i++ {
            Assert.Equal(delRefKinds[i], RefCapabilities.GetParameterRefKind(liveParams[i]))
        }

        // Finding 7 (PRRT_kwDOCzQNb87Dc_Or): distinct specializations of GenericBox<T> are not deduplicated away.
        let boxInt = set.GetConstructed(genericBoxDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let boxBoxInt = set.GetConstructed(genericBoxDef, ImmutableArray.Create[TypeSymbol](boxInt))
        Assert.True(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(boxInt, boxBoxInt))

        // Finding 8 (PRRT_kwDOCzQNb87Dc_O5): lifted value-struct -> reference class (Token? -> Box?).
        let nullableBox = NullableTypeSymbol.Get(box)
        Assert.True(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(nullableToken, nullableBox))
        Assert.False(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(nullableToken, box))
        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                nullableToken,
                nullableBox,
                allowExplicit: false,
                out var liftedBoxRes
            )
        )
        Assert.True(liftedBoxRes.IsLifted)

        // Finding 9 (PRRT_kwDOCzQNb87Dc_PA): `[return: NotNullIfNotNull("text")]` narrows TagName? to TagName for non-null string.
        let nullableString = NullableTypeSymbol.Get(TypeSymbol.String)
        Assert.True(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(TypeSymbol.String, tagName))
        Assert.False(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(nullableString, tagName))
        Assert.True(ConversionClassifier.IsUserDefinedImplicitConversionNullabilityRejection(nullableString, tagName))
    }

    // -------------------------------------------------------------------------
    // 10. Round-2 Copilot review regressions:
    //     - Emit regression for source-declared Box[LocalPayload] -> int32 operator
    //     - Lifted int32? -> Meter? (AreSameTypeIdentity distinguishes Nullable<V> vs V)
    //     - SequenceTypeSymbol / AsyncSequenceTypeSymbol variance to handle-backed IEnumerable/IAsyncEnumerable
    //     - Mixed legacy ImportedTypeSymbol + handle-backed MetadataTypeSymbol operator lookup
    //     - Handle-backed C# 15 [Union] loaded solely via ReferenceResolver.WithReferences
    // -------------------------------------------------------------------------

    @Fact
    func Emit_HandleBacked_SourceDeclaredGenericOperator_EmitsClosedTypeSpecMemberRef() {
        using let fixture = CSharpFixture(
            "namespace BoxOp5144 {\n" +
                "    public readonly struct SourceBox<T> {\n" +
                "        public readonly int Tag;\n" +
                "        public SourceBox(int tag) { Tag = tag; }\n" +
                "        public static implicit operator int(SourceBox<T> box) => box.Tag;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "BoxOp5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let boxMod = set.FindModule("BoxOp5144Lib")!!
        let sourceBoxDef = RequireType(boxMod, "BoxOp5144.SourceBox`1")
        Assert.Null(sourceBoxDef.ClrType)

        let program = BindProgram(
            "package Consumer5144\n" +
                "public struct LocalPayload { public var V int32 }\n" +
                "public func Dummy() int32 -> 0\n",
            resolver
        )
        let localPayload = program.Structs.Single((s StructSymbol) -> s.Name == "LocalPayload")
        let importCtx = CompilationImportContext(set)
        let boxOfLocal = importCtx.GetConstructed(sourceBoxDef, ImmutableArray.Create[TypeSymbol](localPayload))
        Assert.Null(boxOfLocal.ClrType)

        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                boxOfLocal,
                TypeSymbol.Int32,
                allowExplicit: false,
                out var opRes
            )
        )
        Assert.True(
            ConversionMetadataHelpers.TryBridgeMetadataMethodToReflection(
                opRes.OwnerType,
                opRes.Method,
                resolver,
                out var openOpMethod
            )
        )
        Assert.True(openOpMethod.DeclaringType!!.IsGenericTypeDefinition)
        Assert.True(
            BoundClrConversionCallExpression.CanApplyImplicitClrConversion(boxOfLocal, TypeSymbol.Int32, openOpMethod)
        )

        // Build a synthetic function `ReadTag(box SourceBox[LocalPayload]) int32` returning the
        // BoundClrConversionCallExpression and emit a real PE image.
        let boxParam = ParameterSymbol("box", boxOfLocal)
        let fn = FunctionSymbol("ReadTag", ImmutableArray.Create(boxParam), TypeSymbol.Int32)
        let convExpr = BoundClrConversionCallExpression(
            nil,
            BoundVariableExpression(nil, boxParam),
            openOpMethod,
            TypeSymbol.Int32
        )
        let body = BoundBlockStatement(nil, ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, convExpr)))
        let functions = ImmutableDictionary.CreateBuilder[FunctionSymbol, BoundBlockStatement]()
        functions.Add(fn, body)
        let emitProgram = BoundProgram(
            program.EntryPointPackage,
            program.Packages,
            program.Diagnostics,
            functions.ToImmutable(),
            entryPoint: nil,
            program.Statement,
            program.Structs
        )

        using let ms = MemoryStream()
        ReflectionMetadataEmitter.Emit(emitProgram, ms, references: resolver, assemblyName: "Consumer5144Emit")
        let peBytes = ms.ToArray()
        using let peReader = PEReader(ImmutableArray.Create(peBytes))
        let reader = peReader.GetMetadataReader()

        var foundClosedSourceBoxMemberRef = false
        for mrHandle in reader.MemberReferences {
            let mr = reader.GetMemberReference(mrHandle)
            if reader.GetString(mr.Name) != "op_Implicit" {
                continue
            }
            // Parent MUST be a closed TypeSpec `SourceBox`1<LocalPayload>`, never open TypeRef or Int32.
            Assert.Equal(HandleKind.TypeSpecification, mr.Parent.Kind)
            let ts = reader.GetTypeSpecification(TypeSpecificationHandle(mr.Parent))
            var sig = reader.GetBlobReader(ts.Signature)
            Assert.Equal(SignatureTypeCode.GenericTypeInstance, sig.ReadSignatureTypeCode())
            Assert.Equal(SignatureTypeCode.TypeHandle, sig.ReadSignatureTypeCode())
            let openHandle = sig.ReadTypeHandle()
            Assert.Equal(HandleKind.TypeReference, openHandle.Kind)
            let openRef = reader.GetTypeReference(TypeReferenceHandle(openHandle))
            Assert.Equal("SourceBox`1", reader.GetString(openRef.Name))
            Assert.Equal(1, sig.ReadCompressedInteger())
            Assert.Equal(SignatureTypeCode.TypeHandle, sig.ReadSignatureTypeCode())
            let argHandle = sig.ReadTypeHandle()
            Assert.Equal(HandleKind.TypeDefinition, argHandle.Kind)
            let argDef = reader.GetTypeDefinition(TypeDefinitionHandle(argHandle))
            Assert.Equal("LocalPayload", reader.GetString(argDef.Name))
            foundClosedSourceBoxMemberRef = true
        }
        Assert.True(foundClosedSourceBoxMemberRef)
    }

    @Fact
    func ConversionMetadataHelpers_Round2Regressions_LiftedInt32_Sequences_MixedLegacy_And_WithReferencesUnion() {
        // Finding 2 (PRRT_kwDOCzQNb87DdkCo): AreSameTypeIdentity distinguishes int32? vs int32,
        // so lifted int32? -> Meter? is resolved cleanly.
        let meterBytes = EmitLibraryBytes(
            "package DemoMeterR2\n" +
                "public struct Meter {\n" +
                "    public let Value int32\n" +
                "    public init(value int32) { Value = value }\n" +
                "}\n" +
                "public func operator implicit (v int32) Meter -> Meter(v)\n" +
                "public func operator explicit (m Meter) int32 -> m.Value\n",
            "DemoMeterR2Lib"
        )
        let hierarchyBytes = EmitLibraryBytes(
            "package DemoSeqR2\n" + "public open class Animal {}\n" + "public class Dog : Animal {}\n",
            "DemoSeqR2Lib"
        )
        let set = BuildImageSetWithLibraries([][]uint8{meterBytes, hierarchyBytes})
        let meterMod = set.FindModule("DemoMeterR2Lib")!!
        let meterMeta = RequireType(meterMod, "DemoMeterR2.Meter")
        let nullableInt32 = NullableTypeSymbol.Get(TypeSymbol.Int32)
        let nullableMeter = NullableTypeSymbol.Get(meterMeta)

        Assert.False(ConversionMetadataHelpers.AreSameTypeIdentity(nullableInt32, TypeSymbol.Int32))
        Assert.True(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(nullableInt32, nullableMeter))
        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                nullableInt32,
                nullableMeter,
                allowExplicit: false,
                out var liftedMeterRes
            )
        )
        Assert.True(liftedMeterRes.IsLifted)
        Assert.False(liftedMeterRes.FailsNullabilityContract)

        // Finding 3 (PRRT_kwDOCzQNb87DdkCx): SequenceTypeSymbol / AsyncSequenceTypeSymbol variance
        // against handle-backed IEnumerable<T> / IAsyncEnumerable<T>.
        let seqMod = set.FindModule("DemoSeqR2Lib")!!
        let animal = RequireType(seqMod, "DemoSeqR2.Animal")
        let dog = RequireType(seqMod, "DemoSeqR2.Dog")
        let iEnumDef = RequireWellKnown(set, "System.Collections.Generic.IEnumerable`1")
        let iAsyncEnumDef = RequireWellKnown(set, "System.Collections.Generic.IAsyncEnumerable`1")
        let stringMeta = RequireWellKnown(set, "System.String")

        let enumAnimal = set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](animal))
        let enumDog = set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](dog))
        let asyncEnumAnimal = set.GetConstructed(iAsyncEnumDef, ImmutableArray.Create[TypeSymbol](animal))
        let asyncEnumDog = set.GetConstructed(iAsyncEnumDef, ImmutableArray.Create[TypeSymbol](dog))
        let enumStr = set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](stringMeta))
        let enumNullableStr = set.GetConstructed(
            iEnumDef,
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringMeta))
        )

        Assert.True(Conversion.Classify(SequenceTypeSymbol.Get(dog), enumAnimal).IsImplicit)
        Assert.False(Conversion.Classify(SequenceTypeSymbol.Get(animal), enumDog).IsImplicit)
        Assert.True(Conversion.Classify(AsyncSequenceTypeSymbol.Get(dog), asyncEnumAnimal).IsImplicit)
        Assert.False(Conversion.Classify(AsyncSequenceTypeSymbol.Get(animal), asyncEnumDog).IsImplicit)
        Assert.True(Conversion.Classify(SequenceTypeSymbol.Get(TypeSymbol.String), enumNullableStr).IsImplicit)
        Assert.False(
            Conversion.Classify(SequenceTypeSymbol.Get(NullableTypeSymbol.Get(TypeSymbol.String)), enumStr).IsImplicit
        )

        // Finding 4 (PRRT_kwDOCzQNb87DdkC3): mixed legacy ImportedTypeSymbol(Meter) + handle-backed System.Int32.
        using let mixedFixture = CSharpFixture(
            "namespace MixedMeter5144 {\n" +
                "    public readonly struct Meter {\n" +
                "        public readonly int Value;\n" +
                "        public Meter(int v) { Value = v; }\n" +
                "        public static implicit operator Meter(int v) => new Meter(v);\n" +
                "        public static explicit operator int(Meter m) => m.Value;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "MixedMeter5144Lib"
        )
        using let compareMode = MetadataModel.Override(MetadataModelMode.Handles)
        using let mixedResolver = ReferenceResolver.WithReferences([]string{mixedFixture.AssemblyPath})
        Assert.True(mixedResolver.TryResolveType("MixedMeter5144.Meter", out var legacyMeterClr))
        let legacyMeterSym = ImportedTypeSymbol.GetWithoutNullability(
            legacyMeterClr,
            NullabilityFreeReason.TypeStructure
        )
        let mixedSet = mixedResolver.ImageSet!!
        let int32Meta = RequireWellKnown(mixedSet, "System.Int32")
        Assert.Null(int32Meta.ClrType)
        Assert.NotNull(legacyMeterSym.ClrType)
        Assert.True(
            ConversionClassifier.HasUserDefinedConversionForTypes(legacyMeterSym, int32Meta, allowExplicit: true)
        )
        Assert.True(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(int32Meta, legacyMeterSym))

        // Finding 5 (PRRT_kwDOCzQNb87DdkC_): handle-backed C# 15 [Union] loaded solely via WithReferences
        // (not in host AppDomain) is recognized directly from metadata.
        using let unionFixture = CSharpFixture(
            "using System;\n" +
                "using System.Runtime.CompilerServices;\n" +
                "namespace System.Runtime.CompilerServices {\n" +
                "    [AttributeUsage(AttributeTargets.Class | AttributeTargets.Struct, AllowMultiple = false)]\n" +
                "    public sealed class UnionAttribute : Attribute {}\n" +
                "    public interface IUnion { object? Value { get; } }\n" +
                "}\n" +
                "namespace Union5144 {\n" +
                "    [Union]\n" +
                "    public readonly struct PetUnion : IUnion {\n" +
                "        public object? Value { get; }\n" +
                "        public PetUnion(int count) { Value = count; }\n" +
                "        public PetUnion(string name) { Value = name; }\n" +
                "    }\n" +
                "}\n",
            assemblyName: "Union5144Lib"
        )
        using let handlesMode = MetadataModel.Override(MetadataModelMode.Handles)
        using let unionResolver = ReferenceResolver.WithReferences([]string{unionFixture.AssemblyPath})
        let unionSet = unionResolver.ImageSet!!
        let unionMod = unionSet.FindModule("Union5144Lib")!!
        let petUnion = RequireType(unionMod, "Union5144.PetUnion")
        Assert.Null(petUnion.ClrType)

        Assert.True(
            UnionTypeOperations.TryGetUnionType(petUnion, out var resolvedUnion, out _, out _, out var unionInfo)
        )
        Assert.Same(petUnion, resolvedUnion)
        let unionCases = UnionTypeOperations.GetUnionCases(resolvedUnion, unionInfo)
        Assert.Equal(2, unionCases.Length)
        Assert.True(UnionTypeOperations.HasImplicitUnionConversion(TypeSymbol.Int32, petUnion))
        Assert.True(UnionTypeOperations.HasImplicitUnionConversion(TypeSymbol.String, petUnion))
        Assert.False(UnionTypeOperations.HasImplicitUnionConversion(TypeSymbol.Float64, petUnion))
    }

    // -------------------------------------------------------------------------
    // 11. Round-3 Copilot review regressions:
    //     - Non-generic WithReferences lifted conversion (`ComputeIsLifted` + emit)
    //     - Handle-backed named delegate literal materialization & PE emission
    //     - Mixed-model handle-backed `List[string?]` vs legacy `IList[string]` (#4321)
    //     - By-ref `op_Implicit(in S) -> int32` rejection
    //     - WithReferences handle-backed union `BindUnionConversion` + pattern unwrap plans + async clone
    //     - Raw handle-backed `ConstructedMetadataTypeSymbol(Nullable<int32>)` liftability
    // -------------------------------------------------------------------------

    @Fact
    func Emit_HandleBacked_NamedDelegateLiteral_And_LiftedWithReferencesOperator() {
        using let fixture = CSharpFixture(
            "namespace R3Emit5144 {\n" +
                "    public delegate int IntProducer();\n" +
                "    public readonly struct Token {\n" +
                "        public readonly int Id;\n" +
                "        public Token(int id) { Id = id; }\n" +
                "        public static implicit operator int(Token t) => t.Id;\n" +
                "        public static implicit operator Box(Token t) => new Box(t.Id);\n" +
                "    }\n" +
                "    public sealed class Box {\n" +
                "        public readonly int Id;\n" +
                "        public Box(int id) { Id = id; }\n" +
                "    }\n" +
                "}\n",
            assemblyName: "R3Emit5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod = set.FindModule("R3Emit5144Lib")!!
        let intProducer = RequireType(mod, "R3Emit5144.IntProducer")
        let token = RequireType(mod, "R3Emit5144.Token")
        let box = RequireType(mod, "R3Emit5144.Box")
        let nullableDef = RequireWellKnown(set, "System.Nullable`1")
        let int32Meta = RequireWellKnown(set, "System.Int32")
        let metaNullableInt32 = set.GetConstructed(nullableDef, ImmutableArray.Create[TypeSymbol](int32Meta))

        Assert.Null(intProducer.ClrType)
        Assert.Null(token.ClrType)
        Assert.Null(box.ClrType)
        Assert.Null(metaNullableInt32.ClrType)

        // Finding 1 (PRRT_kwDOCzQNb87DeMy8): non-generic WithReferences Token? -> int32? and Token? -> Box?
        // compute IsLifted == true without host-AppDomain loading.
        let nullableToken = NullableTypeSymbol.Get(token)
        let nullableInt32 = NullableTypeSymbol.Get(TypeSymbol.Int32)
        let nullableBox = NullableTypeSymbol.Get(box)

        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                nullableToken,
                nullableInt32,
                allowExplicit: false,
                out var intRes
            )
        )
        Assert.True(
            ConversionMetadataHelpers.TryBridgeMetadataMethodToReflection(
                intRes.OwnerType,
                intRes.Method,
                resolver,
                out var intOpMethod
            )
        )
        Assert.True(
            BoundClrConversionCallExpression.CanApplyImplicitClrConversion(nullableToken, nullableInt32, intOpMethod)
        )
        let tokParam = ParameterSymbol("tok", nullableToken)
        let liftedIntConv = BoundClrConversionCallExpression(
            nil,
            BoundVariableExpression(nil, tokParam),
            intOpMethod,
            nullableInt32
        )
        Assert.True(liftedIntConv.IsLifted)

        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                nullableToken,
                nullableBox,
                allowExplicit: false,
                out var boxRes
            )
        )
        Assert.True(
            ConversionMetadataHelpers.TryBridgeMetadataMethodToReflection(
                boxRes.OwnerType,
                boxRes.Method,
                resolver,
                out var boxOpMethod
            )
        )
        Assert.True(
            BoundClrConversionCallExpression.CanApplyImplicitClrConversion(nullableToken, nullableBox, boxOpMethod)
        )
        let liftedBoxConv = BoundClrConversionCallExpression(
            nil,
            BoundVariableExpression(nil, tokParam),
            boxOpMethod,
            nullableBox
        )
        Assert.True(liftedBoxConv.IsLifted)

        // Finding 7 (PRRT_kwDOCzQNb87DeM0R): raw ConstructedMetadataTypeSymbol(Nullable<int32>) target is liftable.
        Assert.True(BoundClrConversionCallExpression.CanLiftTo(metaNullableInt32))
        Assert.True(BoundClrConversionCallExpression.CanLiftImplicitlyTo(metaNullableInt32))
        Assert.True(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(nullableToken, metaNullableInt32))

        // Finding 2 (PRRT_kwDOCzQNb87DeMzE): function literal -> handle-backed named delegate `IntProducer`
        // classifies as implicit AND emits a PE with `IntProducer::.ctor(object, IntPtr)`.
        let fnType = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, TypeSymbol.Int32)
        Assert.True(Conversion.Classify(fnType, intProducer).IsImplicit)

        let baseProgram = BindProgram("package ConsumerR3\npublic func Make() () -> int32 -> () -> 42\n", resolver)
        let origFn = baseProgram.Functions.Keys.Single((f FunctionSymbol) -> f.Name == "Make")
        let origBody = baseProgram.Functions[origFn]
        let origRet = cast[BoundReturnStatement](origBody.Statements.Single())
        let literalExpr = origRet.Expression!!

        let makeDelFn = FunctionSymbol("MakeProducer", ImmutableArray[ParameterSymbol].Empty, intProducer)
        let delConvExpr = BoundConversionExpression(nil, intProducer, literalExpr)
        let makeDelBody = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, delConvExpr))
        )
        let liftFn = FunctionSymbol("LiftToken", ImmutableArray.Create(tokParam), nullableInt32)
        let liftBody = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, liftedIntConv))
        )
        let fnMap = ImmutableDictionary.CreateBuilder[FunctionSymbol, BoundBlockStatement]()
        fnMap.Add(makeDelFn, makeDelBody)
        fnMap.Add(liftFn, liftBody)
        let emitProgram = BoundProgram(
            baseProgram.EntryPointPackage,
            baseProgram.Packages,
            baseProgram.Diagnostics,
            fnMap.ToImmutable(),
            entryPoint: nil,
            baseProgram.Statement,
            baseProgram.Structs
        )

        using let ms = MemoryStream()
        ReflectionMetadataEmitter.Emit(emitProgram, ms, references: resolver, assemblyName: "ConsumerR3Emit")
        using let peReader = PEReader(ImmutableArray.Create(ms.ToArray()))
        let reader = peReader.GetMetadataReader()

        var foundIntProducerCtor = false
        var foundTokenOpImplicit = false
        for mrHandle in reader.MemberReferences {
            let mr = reader.GetMemberReference(mrHandle)
            let name = reader.GetString(mr.Name)
            if name == ".ctor" && mr.Parent.Kind == HandleKind.TypeReference {
                let tr = reader.GetTypeReference(TypeReferenceHandle(mr.Parent))
                if reader.GetString(tr.Name) == "IntProducer" {
                    foundIntProducerCtor = true
                }
            }
            if name == "op_Implicit" && mr.Parent.Kind == HandleKind.TypeReference {
                let tr = reader.GetTypeReference(TypeReferenceHandle(mr.Parent))
                if reader.GetString(tr.Name) == "Token" {
                    foundTokenOpImplicit = true
                }
            }
        }
        Assert.True(foundIntProducerCtor)
        Assert.True(foundTokenOpImplicit)
    }

    @Fact
    func ConversionAndUnion_Round3Regressions_MixedInvariance_ByRefOperator_And_WithReferencesUnionPlans() {
        // Finding 3 (PRRT_kwDOCzQNb87DeMzR): handle-backed List[string?] vs legacy ImportedTypeSymbol(IList[string]).
        let set = BuildImageSetWithLibraries([][]uint8{})
        let listDef = RequireWellKnown(set, "System.Collections.Generic.List`1")
        let stringMeta = RequireWellKnown(set, "System.String")
        let metaListStr = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](stringMeta))
        let metaListNullableStr = set.GetConstructed(
            listDef,
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringMeta))
        )
        let legacyIListStr = ImportedTypeSymbol.GetConstructed(
            typeof(IList[string]),
            typeof(IList[_]),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
        )
        let legacyIEnumStr = ImportedTypeSymbol.GetConstructed(
            typeof(IEnumerable[string]),
            typeof(IEnumerable[_]),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
        )
        let legacyIEnumNullableStr = ImportedTypeSymbol.GetConstructed(
            typeof(IEnumerable[string]),
            typeof(IEnumerable[_]),
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(TypeSymbol.String))
        )

        Assert.Null(metaListNullableStr.ClrType)
        Assert.NotNull(legacyIListStr.ClrType)
        Assert.False(Conversion.Classify(metaListNullableStr, legacyIListStr).IsImplicit)
        Assert.False(Conversion.Classify(metaListNullableStr, legacyIListStr).Exists)
        Assert.False(Conversion.Classify(metaListNullableStr, legacyIEnumStr).IsImplicit)
        Assert.True(Conversion.Classify(metaListStr, legacyIListStr).IsImplicit)
        Assert.True(Conversion.Classify(metaListStr, legacyIEnumNullableStr).IsImplicit)

        // Finding 4 (PRRT_kwDOCzQNb87DeMzl): reject by-ref `op_Implicit(in S) -> int32`.
        using let inOpFixture = CSharpFixture(
            "namespace InOp5144 {\n" +
                "    public readonly struct InVal {\n" +
                "        public readonly int X;\n" +
                "        public InVal(int x) { X = x; }\n" +
                "        public static implicit operator int(in InVal v) => v.X;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "InOp5144Lib"
        )
        using let inOpMode = MetadataModel.Override(MetadataModelMode.Handles)
        using let inOpResolver = ReferenceResolver.WithReferences([]string{inOpFixture.AssemblyPath})
        let inOpMod = inOpResolver.ImageSet!!.FindModule("InOp5144Lib")!!
        let inValSym = RequireType(inOpMod, "InOp5144.InVal")
        Assert.Null(inValSym.ClrType)
        Assert.False(ConversionClassifier.HasUserDefinedImplicitConversionForTypes(inValSym, TypeSymbol.Int32))
        Assert.False(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                inValSym,
                TypeSymbol.Int32,
                allowExplicit: true,
                out _
            )
        )

        // Findings 5 & 6 (PRRT_kwDOCzQNb87DeMz4, PRRT_kwDOCzQNb87DeM0G):
        // WithReferences handle-backed union BindUnionConversion + null/type/value unwrap plans + CloneWithFreshLocals.
        using let unionFixture = CSharpFixture(
            "using System;\n" +
                "using System.Runtime.CompilerServices;\n" +
                "namespace System.Runtime.CompilerServices {\n" +
                "    [AttributeUsage(AttributeTargets.Class | AttributeTargets.Struct, AllowMultiple = false)]\n" +
                "    public sealed class UnionAttribute : Attribute {}\n" +
                "    public interface IUnion { object? Value { get; } }\n" +
                "}\n" +
                "namespace UnionR35144 {\n" +
                "    [Union]\n" +
                "    public readonly struct ResultUnion : IUnion {\n" +
                "        public object? Value { get; }\n" +
                "        public ResultUnion(int code) { Value = code; }\n" +
                "        public ResultUnion(string text) { Value = text; }\n" +
                "    }\n" +
                "}\n",
            assemblyName: "UnionR35144Lib"
        )
        using let unionMode = MetadataModel.Override(MetadataModelMode.Handles)
        using let unionResolver = ReferenceResolver.WithReferences([]string{unionFixture.AssemblyPath})
        let unionMod = unionResolver.ImageSet!!.FindModule("UnionR35144Lib")!!
        let resultUnion = RequireType(unionMod, "UnionR35144.ResultUnion")
        Assert.Null(resultUnion.ClrType)

        let intLiteral = BoundLiteralExpression(nil, 7)
        Assert.True(
            UnionTypeOperations.TryResolveUnionConversion(
                TypeSymbol.Int32,
                resultUnion,
                intLiteral,
                out var selectedCase,
                out var status,
                out var targetUnionType,
                out var unionInfo,
                out var wrapNullable,
                unionResolver
            )
        )
        Assert.Equal(UnionConversionStatus.Unique, status)
        Assert.NotNull(selectedCase)
        Assert.NotNull(unionInfo)

        let binderCtx = BinderContext(BoundScope(parent: nil))
        let memberLookup = MemberLookup(binderCtx)
        let classifier = ConversionClassifier(
            binderCtx,
            memberLookup,
            bindExpression: (s ExpressionSyntax) -> BoundErrorExpression(s),
            bindExpressionWithTargetType: (s ExpressionSyntax, _ TypeSymbol) -> BoundErrorExpression(s),
            isFormattableStringTargetType: (_ TypeSymbol) -> false,
            bindInterpolatedStringAsFormattable: (
                s InterpolatedStringExpressionSyntax,
                _ TypeSymbol
            ) -> BoundErrorExpression(s),
            createErasedFunctionLiteralAdapter: (l BoundFunctionLiteralExpression, _ FunctionTypeSymbol, _ bool) -> l,
            createClrMethodGroupAdapter: (g BoundClrMethodGroupExpression, _ FunctionTypeSymbol) -> g,
            createUserMethodGroupAdapter: (g BoundMethodGroupExpression) -> g,
            getMethodGroupObservableReturnType: (_ FunctionSymbol, r TypeSymbol) -> r,
            isLvalue: (_ BoundExpression) -> false,
            getRefKindFromModifier: (_ SyntaxToken?) -> RefKind.None,
            refKindToString: (_ RefKind) -> string.Empty,
            bindNativeProtocolConversion: (_ TextLocation, e BoundExpression, _ TypeSymbol) -> e,
            canConvertNativeProtocol: (_ TypeSymbol, _ TypeSymbol) -> false,
            getCurrentFunction: () -> default(FunctionSymbol?)
        )
        let boundCtor = UnionTypeOperations.BindUnionConversion(
            classifier,
            default(TextLocation),
            intLiteral,
            resultUnion,
            selectedCase,
            targetUnionType,
            unionInfo,
            wrapNullable,
            unionResolver
        )
        let clrCtorCall = Assert.IsType[BoundClrConstructorCallExpression](boundCtor)
        Assert.Same(resultUnion, clrCtorCall.Type)
        Assert.Single(clrCtorCall.Arguments)

        let nullPlan = UnionTypeOperations.TryCreateNullCheckPlan(resultUnion, unionResolver)
        Assert.NotNull(nullPlan)
        Assert.Equal(UnionUnwrapKind.NullCheck, nullPlan!!.Kind)

        let typePlan = UnionTypeOperations.TryCreateTypePatternPlan(
            resultUnion,
            TypeSymbol.Int32,
            out var isSelfMatch,
            unionResolver
        )
        Assert.False(isSelfMatch)
        Assert.NotNull(typePlan)
        Assert.NotNull(typePlan!!.AccessMethod)

        let valuePlan = UnionTypeOperations.TryCreateValuePatternPlan(resultUnion, TypeSymbol.Int32, unionResolver)
        Assert.NotNull(valuePlan)
        let resolvedValuePlan = valuePlan!!
        let clonedPlan = UnionTypeOperations.CloneWithFreshLocals(resolvedValuePlan)
        Assert.NotSame(resolvedValuePlan.InputLocal, clonedPlan.InputLocal)
        Assert.Same(resolvedValuePlan.AccessMethod, clonedPlan.AccessMethod)
    }

    // -------------------------------------------------------------------------
    // 12. Round-4 Copilot review regressions:
    //     - Raw ConstructedMetadataTypeSymbol(Nullable<V>) source & target canonicalization + PE emit
    //     - MemberLookup.TryGetDelegateFunctionTypeFromSymbol for handle-backed delegates
    //     - Handle-backed char[] -> string PE emission
    //     - Handle-backed enum & constructed nested enum cast PE emission
    //     - Strict MVID isolation in MetadataDefinitionMatchesReflectionType (homonym host vs synthetic)
    //     - Legacy ImportedTypeSymbol(Derived<T>) -> handle-backed Base<T> upcast
    //     - Delegate ref readonly return decoded from modreq(InAttribute) without IsReadOnlyAttribute
    // -------------------------------------------------------------------------

    @Fact
    func Emit_Round4Regressions_RawMetadataNullable_CharArrayToString_And_HandleBackedEnums() {
        using let fixture = CSharpFixture(
            "namespace R4Emit5144 {\n" +
                "    public readonly struct Token {\n" +
                "        public readonly int Id;\n" +
                "        public Token(int id) { Id = id; }\n" +
                "        public static implicit operator int(Token t) => t.Id;\n" +
                "    }\n" +
                "    public enum Color : byte { Red = 1, Blue = 2 }\n" +
                "    public class Outer<T> {\n" +
                "        public enum NestedKind { Zero = 0, One = 1 }\n" +
                "    }\n" +
                "}\n",
            assemblyName: "R4Emit5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod = set.FindModule("R4Emit5144Lib")!!
        let token = RequireType(mod, "R4Emit5144.Token")
        let colorEnum = RequireType(mod, "R4Emit5144.Color")
        let nestedKindDef = RequireType(mod, "R4Emit5144.Outer`1+NestedKind")
        let nullableDef = RequireWellKnown(set, "System.Nullable`1")
        let int32Meta = RequireWellKnown(set, "System.Int32")
        let charMeta = RequireWellKnown(set, "System.Char")
        let stringMeta = RequireWellKnown(set, "System.String")

        let rawNullableToken = set.GetConstructed(nullableDef, ImmutableArray.Create[TypeSymbol](token))
        let rawNullableInt32 = set.GetConstructed(nullableDef, ImmutableArray.Create[TypeSymbol](int32Meta))
        let metaCharArr = set.GetArray(charMeta)
        let nestedKindInt = set.GetConstructed(nestedKindDef, ImmutableArray.Create[TypeSymbol](int32Meta))

        Assert.Null(rawNullableToken.ClrType)
        Assert.Null(rawNullableInt32.ClrType)
        Assert.Null(metaCharArr.ClrType)
        Assert.Null(colorEnum.ClrType)
        Assert.Null(nestedKindInt.ClrType)

        // Finding 1 (PRRT_kwDOCzQNb87De4Wx): raw ConstructedMetadataTypeSymbol(Nullable<Token>) source
        // and raw ConstructedMetadataTypeSymbol(Nullable<int32>) target canonicalize cleanly (no Nullable<Nullable<V>>)
        // and emit lifted Nullable<Token>::get_HasValue + op_Implicit.
        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                rawNullableToken,
                rawNullableInt32,
                allowExplicit: false,
                out var rawRes
            )
        )
        Assert.True(
            ConversionMetadataHelpers.TryBridgeMetadataMethodToReflection(
                rawRes.OwnerType,
                rawRes.Method,
                resolver,
                out var tokenOpMethod
            )
        )
        let rawTokParam = ParameterSymbol("tok", rawNullableToken)
        let rawLiftedConv = BoundClrConversionCallExpression(
            nil,
            BoundVariableExpression(nil, rawTokParam),
            tokenOpMethod,
            rawNullableInt32
        )
        Assert.True(rawLiftedConv.IsLifted)
        Assert.True(rawLiftedConv.Type.TryGetValueNullableUnderlying(out var liftedResInner))
        Assert.False(ConversionMetadataHelpers.IsValueTypeNullable(liftedResInner))

        let liftRawFn = FunctionSymbol("LiftRaw", ImmutableArray.Create(rawTokParam), rawLiftedConv.Type)
        let liftRawBody = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, rawLiftedConv))
        )

        // Finding 3 (PRRT_kwDOCzQNb87De4XN): handle-backed MetadataArrayTypeSymbol(char) -> string emits String..ctor(char[]).
        let charsParam = ParameterSymbol("chars", metaCharArr)
        let charConvExpr = BoundConversionExpression(nil, stringMeta, BoundVariableExpression(nil, charsParam))
        let charsFn = FunctionSymbol("FromChars", ImmutableArray.Create(charsParam), stringMeta)
        let charsBody = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, charConvExpr))
        )

        // Finding 4 (PRRT_kwDOCzQNb87De4Xb): handle-backed enum & constructed nested enum casts emit cleanly.
        let colorParam = ParameterSymbol("c", colorEnum)
        let colorToInt64 = BoundConversionExpression(nil, TypeSymbol.Int64, BoundVariableExpression(nil, colorParam))
        let colorFn = FunctionSymbol("ColorToLong", ImmutableArray.Create(colorParam), TypeSymbol.Int64)
        let colorBody = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, colorToInt64))
        )
        let nestedParam = ParameterSymbol("nk", nestedKindInt)
        let nestedToInt32 = BoundConversionExpression(nil, TypeSymbol.Int32, BoundVariableExpression(nil, nestedParam))
        let nestedFn = FunctionSymbol("NestedToInt", ImmutableArray.Create(nestedParam), TypeSymbol.Int32)
        let nestedBody = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, nestedToInt32))
        )

        let baseProgram = BindProgram("package ConsumerR4\npublic func Dummy() int32 -> 0\n", resolver)
        let fnMap = ImmutableDictionary.CreateBuilder[FunctionSymbol, BoundBlockStatement]()
        fnMap.Add(liftRawFn, liftRawBody)
        fnMap.Add(charsFn, charsBody)
        fnMap.Add(colorFn, colorBody)
        fnMap.Add(nestedFn, nestedBody)
        let emitProgram = BoundProgram(
            baseProgram.EntryPointPackage,
            baseProgram.Packages,
            baseProgram.Diagnostics,
            fnMap.ToImmutable(),
            entryPoint: nil,
            baseProgram.Statement,
            baseProgram.Structs
        )

        using let ms = MemoryStream()
        ReflectionMetadataEmitter.Emit(emitProgram, ms, references: resolver, assemblyName: "ConsumerR4Emit")
        using let peReader = PEReader(ImmutableArray.Create(ms.ToArray()))
        let reader = peReader.GetMetadataReader()

        var foundGetHasValue = false
        var foundStringCharArrayCtor = false
        for mrHandle in reader.MemberReferences {
            let mr = reader.GetMemberReference(mrHandle)
            let name = reader.GetString(mr.Name)
            if name == "get_HasValue" {
                foundGetHasValue = true
            }
            if name == ".ctor" && mr.Parent.Kind == HandleKind.TypeReference {
                let tr = reader.GetTypeReference(TypeReferenceHandle(mr.Parent))
                if reader.GetString(tr.Name) == "String" {
                    foundStringCharArrayCtor = true
                }
            }
        }
        Assert.True(foundGetHasValue)
        Assert.True(foundStringCharArrayCtor)
    }

    @Fact
    func Round4Regressions_MemberLookupDelegate_MvidHomonym_LegacyDerivedUpcast_And_ModReqInReturn() {
        // Finding 2 (PRRT_kwDOCzQNb87De4XF): MemberLookup.TryGetDelegateFunctionTypeFromSymbol decodes
        // handle-backed delegates so ref-kind checks and return widening adapters run.
        using let delFixture = CSharpFixture(
            "namespace R4Del5144 {\n" +
                "    public delegate int RefDel(ref int x);\n" +
                "    public delegate long LongDel();\n" +
                "    public class Base<T> {}\n" +
                "    public class Derived<T> : Base<T> {}\n" +
                "}\n",
            assemblyName: "R4Del5144Lib"
        )
        using let compareMode = MetadataModel.Override(MetadataModelMode.Handles)
        using let delResolver = ReferenceResolver.WithReferences([]string{delFixture.AssemblyPath})
        let delSet = delResolver.ImageSet!!
        let delMod = delSet.FindModule("R4Del5144Lib")!!
        let refDel = RequireType(delMod, "R4Del5144.RefDel")
        let longDel = RequireType(delMod, "R4Del5144.LongDel")
        let baseDef = RequireType(delMod, "R4Del5144.Base`1")

        Assert.Null(refDel.ClrType)
        Assert.Null(longDel.ClrType)
        Assert.True(MemberLookup.TryGetDelegateFunctionTypeFromSymbol(refDel, out var refFnType))
        Assert.Equal(1, refFnType.Arity)
        Assert.True(MemberLookup.TryGetDelegateFunctionTypeFromSymbol(longDel, out var longFnType))
        Assert.Same(TypeSymbol.Int64, longFnType.ReturnType)

        // By-value lambda (x int32) -> x MUST be rejected for RefDel(ref int).
        let lambdaProgram = BindProgram(
            "package R4Lambda\npublic func MakeByVal() (int32) -> int32 -> (x int32) -> x\n",
            delResolver
        )
        let byValFn = lambdaProgram.Functions.Keys.Single((f FunctionSymbol) -> f.Name == "MakeByVal")
        let byValLiteral = cast[BoundReturnStatement](lambdaProgram.Functions[byValFn].Statements.Single()).Expression!!
        let diagBag = DiagnosticBag()
        let binderCtx = BinderContext(BoundScope(parent: nil))
        let classifier = ConversionClassifier(
            binderCtx,
            MemberLookup(binderCtx),
            bindExpression: (s ExpressionSyntax) -> BoundErrorExpression(s),
            bindExpressionWithTargetType: (s ExpressionSyntax, _ TypeSymbol) -> BoundErrorExpression(s),
            isFormattableStringTargetType: (_ TypeSymbol) -> false,
            bindInterpolatedStringAsFormattable: (
                s InterpolatedStringExpressionSyntax,
                _ TypeSymbol
            ) -> BoundErrorExpression(s),
            createErasedFunctionLiteralAdapter: (l BoundFunctionLiteralExpression, _ FunctionTypeSymbol, _ bool) -> l,
            createClrMethodGroupAdapter: (g BoundClrMethodGroupExpression, _ FunctionTypeSymbol) -> g,
            createUserMethodGroupAdapter: (g BoundMethodGroupExpression) -> g,
            getMethodGroupObservableReturnType: (_ FunctionSymbol, r TypeSymbol) -> r,
            isLvalue: (_ BoundExpression) -> false,
            getRefKindFromModifier: (_ SyntaxToken?) -> RefKind.None,
            refKindToString: (_ RefKind) -> string.Empty,
            bindNativeProtocolConversion: (_ TextLocation, e BoundExpression, _ TypeSymbol) -> e,
            canConvertNativeProtocol: (_ TypeSymbol, _ TypeSymbol) -> false,
            getCurrentFunction: () -> default(FunctionSymbol?)
        )
        let boundRefResult = classifier.BindConversion(
            default(TextLocation),
            byValLiteral,
            refDel,
            allowExplicit: false
        )
        Assert.IsType[BoundErrorExpression](boundRefResult)
        Assert.NotEmpty(binderCtx.Diagnostics)
        Assert.Empty(diagBag)

        // Return-widening lambda () -> 42 targeting handle-backed `LongDel` (`() -> int64`) MUST invoke
        // the return-adapter factory with the decoded `() -> int64` delegate function type and emit cleanly.
        let intLitProgram = BindProgram(
            "package R4LongLambda\npublic func MakeInt32() () -> int32 -> () -> 42\n",
            delResolver
        )
        let intLitFn = intLitProgram.Functions.Keys.Single((f FunctionSymbol) -> f.Name == "MakeInt32")
        let intLitExpr = cast[BoundReturnStatement](intLitProgram.Functions[intLitFn].Statements.Single()).Expression!!
        var adaptedTarget FunctionTypeSymbol? = nil
        let longCtx = BinderContext(BoundScope(parent: nil))
        let longClassifier = ConversionClassifier(
            longCtx,
            MemberLookup(longCtx),
            bindExpression: (s ExpressionSyntax) -> BoundErrorExpression(s),
            bindExpressionWithTargetType: (s ExpressionSyntax, _ TypeSymbol) -> BoundErrorExpression(s),
            isFormattableStringTargetType: (_ TypeSymbol) -> false,
            bindInterpolatedStringAsFormattable: (
                s InterpolatedStringExpressionSyntax,
                _ TypeSymbol
            ) -> BoundErrorExpression(s),
            createErasedFunctionLiteralAdapter: (
                l BoundFunctionLiteralExpression,
                targetFn FunctionTypeSymbol,
                _ bool
            ) -> {
                adaptedTarget = targetFn
                return l
            },
            createClrMethodGroupAdapter: (g BoundClrMethodGroupExpression, _ FunctionTypeSymbol) -> g,
            createUserMethodGroupAdapter: (g BoundMethodGroupExpression) -> g,
            getMethodGroupObservableReturnType: (_ FunctionSymbol, r TypeSymbol) -> r,
            isLvalue: (_ BoundExpression) -> false,
            getRefKindFromModifier: (_ SyntaxToken?) -> RefKind.None,
            refKindToString: (_ RefKind) -> string.Empty,
            bindNativeProtocolConversion: (_ TextLocation, e BoundExpression, _ TypeSymbol) -> e,
            canConvertNativeProtocol: (_ TypeSymbol, _ TypeSymbol) -> false,
            getCurrentFunction: () -> default(FunctionSymbol?)
        )
        let boundLongResult = longClassifier.BindConversion(
            default(TextLocation),
            intLitExpr,
            longDel,
            allowExplicit: false
        )
        Assert.Empty(longCtx.Diagnostics)
        Assert.NotNull(adaptedTarget)
        Assert.Same(TypeSymbol.Int64, adaptedTarget!!.ReturnType)
        Assert.IsType[BoundConversionExpression](boundLongResult)

        // Finding 6 (PRRT_kwDOCzQNb87De4X6): legacy ImportedTypeSymbol(Derived<int32>) -> handle-backed Base<int32>
        // (and #4321 preserved for Derived<string?> -> Base<string>).
        Assert.True(delResolver.TryResolveType("R4Del5144.Derived`1", out var derivedOpenClr))
        let int32Clr = delResolver.MapClrTypeToReferences(typeof(int32))
        let stringClr = delResolver.MapClrTypeToReferences(typeof(string))
        let legacyDerivedInt = ImportedTypeSymbol.GetConstructed(
            derivedOpenClr.MakeGenericType(int32Clr),
            derivedOpenClr,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        let legacyDerivedNullStr = ImportedTypeSymbol.GetConstructed(
            derivedOpenClr.MakeGenericType(stringClr),
            derivedOpenClr,
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(TypeSymbol.String))
        )
        let int32Meta = RequireWellKnown(delSet, "System.Int32")
        let stringMeta = RequireWellKnown(delSet, "System.String")
        let metaBaseInt = delSet.GetConstructed(baseDef, ImmutableArray.Create[TypeSymbol](int32Meta))
        let metaBaseStr = delSet.GetConstructed(baseDef, ImmutableArray.Create[TypeSymbol](stringMeta))

        Assert.True(Conversion.Classify(legacyDerivedInt, metaBaseInt).IsImplicit)
        Assert.False(Conversion.Classify(legacyDerivedNullStr, metaBaseStr).IsImplicit)

        // Finding 5 (PRRT_kwDOCzQNb87De4Xo): MetadataDefinitionMatchesReflectionType never conflates
        // host-loaded R4HomonymWidget with a distinct synthetic assembly's same-named type.
        let homonymBytes = EmitLibraryBytes(
            "package GSharp.Core.Tests.CodeAnalysis.Binding\npublic class R4HomonymWidget {}\n",
            "SyntheticR4HomonymAsm"
        )
        let homonymSet = BuildImageSetWithLibraries([][]uint8{homonymBytes})
        let homonymMod = homonymSet.FindModule("SyntheticR4HomonymAsm")!!
        let syntheticWidget = RequireType(homonymMod, "GSharp.Core.Tests.CodeAnalysis.Binding.R4HomonymWidget")
        Assert.False(
            ConversionMetadataHelpers.MetadataDefinitionMatchesReflectionType(syntheticWidget, typeof(R4HomonymWidget))
        )
        Assert.False(ConversionMetadataHelpers.SymbolMatchesReflectionType(syntheticWidget, typeof(R4HomonymWidget)))

        // Finding 7 (PRRT_kwDOCzQNb87De4YO): delegate with `modreq(InAttribute)` on return type (and NO
        // `[IsReadOnlyAttribute]` on the return parameter) decodes as `RefKind.RefReadOnly`.
        let modReqDelBytes = BuildModReqInReturnDelegateAssembly("ModReqInDel5144")
        let modReqSet = BuildImageSetWithLibraries([][]uint8{modReqDelBytes})
        let modReqMod = modReqSet.FindModule("ModReqInDel5144")!!
        let modReqDel = RequireType(modReqMod, "ModReqInDel5144.ModReqOnlyRefRoDel")
        Assert.Null(modReqDel.ClrType)
        Assert.True(modReqDel.Kinds.IsDelegate)
        let _ = ConversionClassifier.GetMethodGroupTargetRefKinds(modReqDel, 0, out var modReqReturnRefKind)
        Assert.Equal(RefKind.RefReadOnly, modReqReturnRefKind)
    }

    // -------------------------------------------------------------------------
    // 13. Round-5 Copilot review regressions (all 6 findings, bind + PE emit):
    //     - 4904843127: predefined direct wrapping (int32 -> raw Nullable<int32>) & lifted numeric
    //       (raw Nullable<int32> -> raw Nullable<int64>) bind & emit cleanly
    //     - 4904843148: nonconstant handle-backed System.Int32 -> System.Int64 numeric emit
    //     - 4904843161: handle-backed Point boxing to metadata Object/ValueType, Color enum boxing
    //       to metadata Enum, and explicit unboxing Object/ValueType -> Point
    //     - 4904843172: handle-backed Dog : Animal reference upcast emit
    //     - 4904843189: non-SZ char arrays (char[,] / char[*]) rejected (not String(char[]))
    //       while SZ char[] emits cleanly
    //     - 4904843203: direct op_Implicit(int?) -> Meter accepts raw Nullable<int32>
    // -------------------------------------------------------------------------

    @Fact
    func Round5Regressions_All6Findings_BindAndEmit() {
        using let fixture = CSharpFixture(
            "namespace R5Bind5144 {\n" +
                "    public readonly struct Meter {\n" +
                "        public readonly int Value;\n" +
                "        public Meter(int v) { Value = v; }\n" +
                "        public static implicit operator Meter(int? v) => new Meter(v ?? 0);\n" +
                "    }\n" +
                "    public struct Point { public int X; }\n" +
                "    public enum Color { Red = 1 }\n" +
                "    public class Animal {}\n" +
                "    public class Dog : Animal {}\n" +
                "}\n",
            assemblyName: "R5Bind5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod = set.FindModule("R5Bind5144Lib")!!
        let meter = RequireType(mod, "R5Bind5144.Meter")
        let point = RequireType(mod, "R5Bind5144.Point")
        let color = RequireType(mod, "R5Bind5144.Color")
        let animal = RequireType(mod, "R5Bind5144.Animal")
        let dog = RequireType(mod, "R5Bind5144.Dog")
        let nullableDef = RequireWellKnown(set, "System.Nullable`1")
        let int32Meta = RequireWellKnown(set, "System.Int32")
        let int64Meta = RequireWellKnown(set, "System.Int64")
        let charMeta = RequireWellKnown(set, "System.Char")
        let objectMeta = RequireWellKnown(set, "System.Object")
        let valueTypeMeta = RequireWellKnown(set, "System.ValueType")
        let enumMeta = RequireWellKnown(set, "System.Enum")

        let rawNullableInt32 = set.GetConstructed(nullableDef, ImmutableArray.Create[TypeSymbol](int32Meta))
        let rawNullableInt64 = set.GetConstructed(nullableDef, ImmutableArray.Create[TypeSymbol](int64Meta))
        Assert.Null(rawNullableInt32.ClrType)
        Assert.Null(rawNullableInt64.ClrType)
        Assert.Null(int32Meta.ClrType)
        Assert.Null(int64Meta.ClrType)
        Assert.Null(point.ClrType)
        Assert.Null(dog.ClrType)

        // 4904843203: direct op_Implicit(int?) -> Meter accepts raw Nullable<int32>.
        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                rawNullableInt32,
                meter,
                allowExplicit: false,
                out var directOpRes
            )
        )
        Assert.False(directOpRes.IsLifted)
        Assert.True(
            ConversionMetadataHelpers.TryBridgeMetadataMethodToReflection(
                directOpRes.OwnerType,
                directOpRes.Method,
                resolver,
                out var directOpMethod
            )
        )
        Assert.True(
            BoundClrConversionCallExpression.CanApplyImplicitClrConversion(rawNullableInt32, meter, directOpMethod)
        )

        let binderCtx = BinderContext(BoundScope(parent: nil, references: resolver))
        let classifier = ConversionClassifier(
            binderCtx,
            MemberLookup(binderCtx),
            bindExpression: (s ExpressionSyntax) -> BoundErrorExpression(s),
            bindExpressionWithTargetType: (s ExpressionSyntax, _ TypeSymbol) -> BoundErrorExpression(s),
            isFormattableStringTargetType: (_ TypeSymbol) -> false,
            bindInterpolatedStringAsFormattable: (
                s InterpolatedStringExpressionSyntax,
                _ TypeSymbol
            ) -> BoundErrorExpression(s),
            createErasedFunctionLiteralAdapter: (l BoundFunctionLiteralExpression, _ FunctionTypeSymbol, _ bool) -> l,
            createClrMethodGroupAdapter: (g BoundClrMethodGroupExpression, _ FunctionTypeSymbol) -> g,
            createUserMethodGroupAdapter: (g BoundMethodGroupExpression) -> g,
            getMethodGroupObservableReturnType: (_ FunctionSymbol, r TypeSymbol) -> r,
            isLvalue: (_ BoundExpression) -> false,
            getRefKindFromModifier: (_ SyntaxToken?) -> RefKind.None,
            refKindToString: (_ RefKind) -> string.Empty,
            bindNativeProtocolConversion: (_ TextLocation, e BoundExpression, _ TypeSymbol) -> e,
            canConvertNativeProtocol: (_ TypeSymbol, _ TypeSymbol) -> false,
            getCurrentFunction: () -> default(FunctionSymbol?)
        )

        // 4904843127: direct wrapping + lifted numeric on raw ConstructedMetadataTypeSymbol(Nullable<V>).
        let intParam = ParameterSymbol("n", TypeSymbol.Int32)
        let boundWrap = classifier.BindConversion(
            default(TextLocation),
            BoundVariableExpression(nil, intParam),
            rawNullableInt32,
            allowExplicit: false
        )
        Assert.Empty(binderCtx.Diagnostics)
        Assert.True(boundWrap.Type.IsStatedNullable)

        let rawInt32Param = ParameterSymbol("ni", rawNullableInt32)
        let boundLiftedWiden = classifier.BindConversion(
            default(TextLocation),
            BoundVariableExpression(nil, rawInt32Param),
            rawNullableInt64,
            allowExplicit: false
        )
        Assert.Empty(binderCtx.Diagnostics)
        Assert.True(boundLiftedWiden.Type.IsStatedNullable)

        let boundDirectMeter = classifier.BindConversion(
            default(TextLocation),
            BoundVariableExpression(nil, rawInt32Param),
            meter,
            allowExplicit: false
        )
        Assert.Empty(binderCtx.Diagnostics)
        let directMeterCall = Assert.IsType[BoundClrConversionCallExpression](boundDirectMeter)
        Assert.False(directMeterCall.IsLifted)

        // 4904843148: nonconstant handle-backed System.Int32 -> System.Int64 numeric widening.
        let metaIntParam = ParameterSymbol("mi", int32Meta)
        let boundMetaWiden = classifier.BindConversion(
            default(TextLocation),
            BoundVariableExpression(nil, metaIntParam),
            int64Meta,
            allowExplicit: false
        )
        Assert.Empty(binderCtx.Diagnostics)

        // 4904843161: handle-backed boxing (Point -> Object/ValueType, Color -> Enum) and unboxing (Object/ValueType -> Point).
        let ptParam = ParameterSymbol("p", point)
        let boxPtObj = classifier.BindConversion(
            default(TextLocation),
            BoundVariableExpression(nil, ptParam),
            objectMeta,
            allowExplicit: false
        )
        let boxPtVt = classifier.BindConversion(
            default(TextLocation),
            BoundVariableExpression(nil, ptParam),
            valueTypeMeta,
            allowExplicit: false
        )
        let colorParam = ParameterSymbol("c", color)
        let boxColorEnum = classifier.BindConversion(
            default(TextLocation),
            BoundVariableExpression(nil, colorParam),
            enumMeta,
            allowExplicit: false
        )
        let objParam = ParameterSymbol("o", objectMeta)
        let unboxObjPt = classifier.BindConversion(
            default(TextLocation),
            BoundVariableExpression(nil, objParam),
            point,
            allowExplicit: true
        )
        let vtParam = ParameterSymbol("v", valueTypeMeta)
        let unboxVtPt = classifier.BindConversion(
            default(TextLocation),
            BoundVariableExpression(nil, vtParam),
            point,
            allowExplicit: true
        )
        Assert.Empty(binderCtx.Diagnostics)

        // 4904843172: handle-backed Dog : Animal reference upcast.
        let dogParam = ParameterSymbol("d", dog)
        let boundUpcast = classifier.BindConversion(
            default(TextLocation),
            BoundVariableExpression(nil, dogParam),
            animal,
            allowExplicit: false
        )
        Assert.Empty(binderCtx.Diagnostics)

        // Emit all functions into a real PE and verify metadata & emission succeed cleanly.
        let baseProgram = BindProgram("package ConsumerR5\npublic func Dummy() int32 -> 0\n", resolver)
        let fnMap = ImmutableDictionary.CreateBuilder[FunctionSymbol, BoundBlockStatement]()
        fnMap.Add(
            FunctionSymbol("WrapRaw", ImmutableArray.Create(intParam), boundWrap.Type),
            BoundBlockStatement(nil, ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, boundWrap)))
        )
        fnMap.Add(
            FunctionSymbol("LiftWidenRaw", ImmutableArray.Create(rawInt32Param), boundLiftedWiden.Type),
            BoundBlockStatement(nil, ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, boundLiftedWiden)))
        )
        fnMap.Add(
            FunctionSymbol("DirectMeter", ImmutableArray.Create(rawInt32Param), meter),
            BoundBlockStatement(nil, ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, boundDirectMeter)))
        )
        fnMap.Add(
            FunctionSymbol("MetaIntToLong", ImmutableArray.Create(metaIntParam), int64Meta),
            BoundBlockStatement(nil, ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, boundMetaWiden)))
        )
        fnMap.Add(
            FunctionSymbol("BoxPointObj", ImmutableArray.Create(ptParam), objectMeta),
            BoundBlockStatement(nil, ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, boxPtObj)))
        )
        fnMap.Add(
            FunctionSymbol("BoxPointVt", ImmutableArray.Create(ptParam), valueTypeMeta),
            BoundBlockStatement(nil, ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, boxPtVt)))
        )
        fnMap.Add(
            FunctionSymbol("BoxColorEnum", ImmutableArray.Create(colorParam), enumMeta),
            BoundBlockStatement(nil, ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, boxColorEnum)))
        )
        fnMap.Add(
            FunctionSymbol("UnboxObjPoint", ImmutableArray.Create(objParam), point),
            BoundBlockStatement(nil, ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, unboxObjPt)))
        )
        fnMap.Add(
            FunctionSymbol("UnboxVtPoint", ImmutableArray.Create(vtParam), point),
            BoundBlockStatement(nil, ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, unboxVtPt)))
        )
        fnMap.Add(
            FunctionSymbol("UpcastDog", ImmutableArray.Create(dogParam), animal),
            BoundBlockStatement(nil, ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, boundUpcast)))
        )
        let emitProgram = BoundProgram(
            baseProgram.EntryPointPackage,
            baseProgram.Packages,
            baseProgram.Diagnostics,
            fnMap.ToImmutable(),
            entryPoint: nil,
            baseProgram.Statement,
            baseProgram.Structs
        )
        using let ms = MemoryStream()
        ReflectionMetadataEmitter.Emit(emitProgram, ms, references: resolver, assemblyName: "ConsumerR5Emit")
        using let peReader = PEReader(ImmutableArray.Create(ms.ToArray()))
        let reader = peReader.GetMetadataReader()
        var foundGetHasValue = false
        var foundOpImplicit = false
        for mrHandle in reader.MemberReferences {
            let name = reader.GetString(reader.GetMemberReference(mrHandle).Name)
            if name == "get_HasValue" {
                foundGetHasValue = true
            }
            if name == "op_Implicit" {
                foundOpImplicit = true
            }
        }
        Assert.True(foundGetHasValue)
        Assert.True(foundOpImplicit)

        // 4905502489: decode per-method IL opcodes for every emitted function to verify exact CIL instructions.
        let wrapOps = DecodeMethodOpcodes(peReader, reader, "WrapRaw")
        Assert.Contains(ILOpCode.Newobj, wrapOps)

        let liftWidenOps = DecodeMethodOpcodes(peReader, reader, "LiftWidenRaw")
        Assert.Contains(ILOpCode.Call, liftWidenOps)
        Assert.Contains(ILOpCode.Conv_i8, liftWidenOps)
        Assert.Contains(ILOpCode.Newobj, liftWidenOps)
        Assert.Contains(ILOpCode.Initobj, liftWidenOps)

        let directMeterOps = DecodeMethodOpcodes(peReader, reader, "DirectMeter")
        Assert.Contains(ILOpCode.Call, directMeterOps)
        Assert.DoesNotContain(ILOpCode.Initobj, directMeterOps)

        let metaWidenOps = DecodeMethodOpcodes(peReader, reader, "MetaIntToLong")
        Assert.Contains(ILOpCode.Conv_i8, metaWidenOps)

        Assert.Contains(ILOpCode.Box, DecodeMethodOpcodes(peReader, reader, "BoxPointObj"))
        Assert.Contains(ILOpCode.Box, DecodeMethodOpcodes(peReader, reader, "BoxPointVt"))
        Assert.Contains(ILOpCode.Box, DecodeMethodOpcodes(peReader, reader, "BoxColorEnum"))
        Assert.Contains(ILOpCode.Unbox_any, DecodeMethodOpcodes(peReader, reader, "UnboxObjPoint"))
        Assert.Contains(ILOpCode.Unbox_any, DecodeMethodOpcodes(peReader, reader, "UnboxVtPoint"))

        let upcastOps = DecodeMethodOpcodes(peReader, reader, "UpcastDog")
        Assert.Contains(ILOpCode.Ldarg_0, upcastOps)
        Assert.Contains(ILOpCode.Ret, upcastOps)
        Assert.DoesNotContain(ILOpCode.Castclass, upcastOps)
        Assert.DoesNotContain(ILOpCode.Box, upcastOps)
        Assert.DoesNotContain(ILOpCode.Unbox_any, upcastOps)

        // 4904843189: Non-SZ char arrays (`char[,]` and `char[*]`) MUST NOT classify or emit as `String(char[])`.
        let char2d = RectangularArrayTypeSymbol.Get(charMeta, 2)
        let charNonVector = set.GetNonVectorArray(charMeta)
        let charSz = set.GetArray(charMeta)
        Assert.False(Conversion.Classify(char2d, TypeSymbol.String).Exists)
        Assert.False(Conversion.Classify(charNonVector, TypeSymbol.String).Exists)
        Assert.True(Conversion.Classify(charSz, TypeSymbol.String).IsExplicit)
    }

    // -------------------------------------------------------------------------
    // 14. Round-6 Copilot review regressions:
    //     - 4905502338: TryGetSymbolicConversionReturnType recognizes ConstructedMetadataTypeSymbol owners
    //       so `Box[LocalValue?] -> LocalValue?` does NOT emit a spurious `Nullable<LocalValue>::.ctor`
    //     - 4905502377: BoundClrConversionCallExpression selects target specialization for nested
    //       `WrapBox[LocalPayload] -> WrapBox[WrapBox[LocalPayload]]` with source-defined `LocalPayload`
    //     - 4905502432: Handle-backed delegate `[AllowNull]` parameter widens input nullability
    //     - 4905502455: Handle-backed delegate `params` parameter preserves `IsVariadic`
    // -------------------------------------------------------------------------

    @Fact
    func Round6Regressions_SymbolicReturnNullable_NestedGenericOwner_AllowNull_And_ParamsDelegate() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System.Diagnostics.CodeAnalysis;\n" +
                "namespace R6Bind5144 {\n" +
                "    public readonly struct UnwrapBox<T> {\n" +
                "        public readonly T Value;\n" +
                "        public UnwrapBox(T value) { Value = value; }\n" +
                "        public static implicit operator T(UnwrapBox<T> b) => b.Value;\n" +
                "    }\n" +
                "    public readonly struct WrapBox<T> {\n" +
                "        public readonly T Value;\n" +
                "        public WrapBox(T value) { Value = value; }\n" +
                "        public static implicit operator WrapBox<T>(T value) => new WrapBox<T>(value);\n" +
                "    }\n" +
                "    public delegate void AllowNullDel([AllowNull] string text);\n" +
                "    public delegate void ParamsDel(params int[] values);\n" +
                "}\n",
            assemblyName: "R6Bind5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod = set.FindModule("R6Bind5144Lib")!!
        let unwrapBoxDef = RequireType(mod, "R6Bind5144.UnwrapBox`1")
        let wrapBoxDef = RequireType(mod, "R6Bind5144.WrapBox`1")
        let allowNullDel = RequireType(mod, "R6Bind5144.AllowNullDel")
        let paramsDel = RequireType(mod, "R6Bind5144.ParamsDel")

        // 4905502432: [AllowNull] on handle-backed delegate parameter widens input to Nullable.
        Assert.True(MemberLookup.TryGetDelegateFunctionTypeFromSymbol(allowNullDel, out var allowNullFn))
        Assert.Equal(1, allowNullFn.Arity)
        Assert.Equal(ReferenceNullabilityKind.Nullable, allowNullFn.ParameterTypes[0].ReferenceNullability)

        // 4905502455: `params` on handle-backed delegate parameter preserves `IsVariadic`.
        Assert.True(MemberLookup.TryGetDelegateFunctionTypeFromSymbol(paramsDel, out var paramsFn))
        Assert.Equal(1, paramsFn.Arity)
        Assert.Single(paramsFn.IsVariadic)
        Assert.True(paramsFn.IsVariadic[0])

        // Build source-defined `struct LocalValue` and `class LocalPayload` in a consumer compilation.
        let baseProgram = BindProgram(
            "package ConsumerR6\n" +
                "public struct LocalValue { public var X int32 }\n" +
                "public class LocalPayload { public var Id int32 }\n" +
                "public func Dummy() int32 -> 0\n",
            resolver
        )
        let localValue = baseProgram.Structs.Single((s StructSymbol) -> s.Name == "LocalValue")
        let localPayload = baseProgram.Structs.Single((s StructSymbol) -> s.Name == "LocalPayload")
        let importCtx = CompilationImportContext(set)

        // 4905502338: UnwrapBox[LocalValue?] -> LocalValue? via `UnwrapBox<T>.op_Implicit(UnwrapBox<T>) -> T`.
        let nullableLocalValue = NullableTypeSymbol.Get(localValue)
        let unwrapBoxOfNullable = importCtx.GetConstructed(
            unwrapBoxDef,
            ImmutableArray.Create[TypeSymbol](nullableLocalValue)
        )
        Assert.Null(unwrapBoxOfNullable.ClrType)
        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                unwrapBoxOfNullable,
                nullableLocalValue,
                allowExplicit: false,
                out var unwrapRes
            )
        )
        Assert.True(
            ConversionMetadataHelpers.TryBridgeMetadataMethodToReflection(
                unwrapRes.OwnerType,
                unwrapRes.Method,
                resolver,
                out var unwrapOpMethod
            )
        )
        Assert.True(
            BoundClrConversionCallExpression.CanApplyImplicitClrConversion(
                unwrapBoxOfNullable,
                nullableLocalValue,
                unwrapOpMethod
            )
        )
        let unwrapParam = ParameterSymbol("b", unwrapBoxOfNullable)
        let unwrapConv = BoundClrConversionCallExpression(
            nil,
            BoundVariableExpression(nil, unwrapParam),
            unwrapOpMethod,
            nullableLocalValue
        )
        Assert.False(unwrapConv.IsLifted)
        Assert.True(MethodBodyEmitter.ReturnsValueTypeNullable(unwrapConv))

        // 4905502377: WrapBox[LocalPayload] -> WrapBox[WrapBox[LocalPayload]] via `WrapBox<T>.op_Implicit(T) -> WrapBox<T>`.
        let wrapOfPayload = importCtx.GetConstructed(wrapBoxDef, ImmutableArray.Create[TypeSymbol](localPayload))
        let wrapOfWrapOfPayload = importCtx.GetConstructed(wrapBoxDef, ImmutableArray.Create[TypeSymbol](wrapOfPayload))
        Assert.Null(wrapOfPayload.ClrType)
        Assert.Null(wrapOfWrapOfPayload.ClrType)
        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                wrapOfPayload,
                wrapOfWrapOfPayload,
                allowExplicit: false,
                out var wrapRes
            )
        )
        Assert.True(
            ConversionMetadataHelpers.TryBridgeMetadataMethodToReflection(
                wrapRes.OwnerType,
                wrapRes.Method,
                resolver,
                out var wrapOpMethod
            )
        )
        Assert.True(
            BoundClrConversionCallExpression.CanApplyImplicitClrConversion(
                wrapOfPayload,
                wrapOfWrapOfPayload,
                wrapOpMethod
            )
        )
        let binderCtx = BinderContext(BoundScope(parent: nil, references: resolver))
        let classifier = ConversionClassifier(
            binderCtx,
            MemberLookup(binderCtx),
            bindExpression: (s ExpressionSyntax) -> BoundErrorExpression(s),
            bindExpressionWithTargetType: (s ExpressionSyntax, _ TypeSymbol) -> BoundErrorExpression(s),
            isFormattableStringTargetType: (_ TypeSymbol) -> false,
            bindInterpolatedStringAsFormattable: (
                s InterpolatedStringExpressionSyntax,
                _ TypeSymbol
            ) -> BoundErrorExpression(s),
            createErasedFunctionLiteralAdapter: (l BoundFunctionLiteralExpression, _ FunctionTypeSymbol, _ bool) -> l,
            createClrMethodGroupAdapter: (g BoundClrMethodGroupExpression, _ FunctionTypeSymbol) -> g,
            createUserMethodGroupAdapter: (g BoundMethodGroupExpression) -> g,
            getMethodGroupObservableReturnType: (_ FunctionSymbol, r TypeSymbol) -> r,
            isLvalue: (_ BoundExpression) -> false,
            getRefKindFromModifier: (_ SyntaxToken?) -> RefKind.None,
            refKindToString: (_ RefKind) -> string.Empty,
            bindNativeProtocolConversion: (_ TextLocation, e BoundExpression, _ TypeSymbol) -> e,
            canConvertNativeProtocol: (_ TypeSymbol, _ TypeSymbol) -> false,
            getCurrentFunction: () -> default(FunctionSymbol?)
        )
        let wrapParam = ParameterSymbol("w", wrapOfPayload)
        let boundWrapConv = classifier.BindConversion(
            default(TextLocation),
            BoundVariableExpression(nil, wrapParam),
            wrapOfWrapOfPayload,
            allowExplicit: false
        )
        Assert.Empty(binderCtx.Diagnostics)
        Assert.IsType[BoundClrConversionCallExpression](boundWrapConv)

        // Emit both functions into a PE and decode their IL to verify exact emitted instructions.
        let fnMap = ImmutableDictionary.CreateBuilder[FunctionSymbol, BoundBlockStatement]()
        fnMap.Add(
            FunctionSymbol("UnwrapBoxNullableLocalValue", ImmutableArray.Create(unwrapParam), nullableLocalValue),
            BoundBlockStatement(nil, ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, unwrapConv)))
        )
        fnMap.Add(
            FunctionSymbol("NestWrapBoxLocalPayload", ImmutableArray.Create(wrapParam), wrapOfWrapOfPayload),
            BoundBlockStatement(nil, ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, boundWrapConv)))
        )
        let emitProgram = BoundProgram(
            baseProgram.EntryPointPackage,
            baseProgram.Packages,
            baseProgram.Diagnostics,
            fnMap.ToImmutable(),
            entryPoint: nil,
            baseProgram.Statement,
            baseProgram.Structs
        )
        using let ms = MemoryStream()
        ReflectionMetadataEmitter.Emit(emitProgram, ms, references: resolver, assemblyName: "ConsumerR6Emit")
        using let peReader = PEReader(ImmutableArray.Create(ms.ToArray()))
        let reader = peReader.GetMetadataReader()

        // UnwrapBox[LocalValue?] -> LocalValue? MUST emit `call op_Implicit` and NO `newobj Nullable<LocalValue>::.ctor`.
        let unwrapOps = DecodeMethodOpcodes(peReader, reader, "UnwrapBoxNullableLocalValue")
        Assert.Contains(ILOpCode.Call, unwrapOps)
        Assert.DoesNotContain(ILOpCode.Newobj, unwrapOps)

        // WrapBox[LocalPayload] -> WrapBox[WrapBox[LocalPayload]] MUST emit `call op_Implicit` cleanly.
        let nestOps = DecodeMethodOpcodes(peReader, reader, "NestWrapBoxLocalPayload")
        Assert.Contains(ILOpCode.Call, nestOps)
    }

    // -------------------------------------------------------------------------
    // 15. Round-7 Copilot review regressions:
    //     - 4905650593: Missing-assembly legacy B::N.Widget MUST NOT match handle-backed A::N.Widget
    //       (neither directly nor inside nested generic arguments such as List[A::Widget] vs List[B::Widget])
    //     - 4905650609: Raw metadata Nullable<SourceBox[LocalPayload]> -> int32? canonicalizes operand
    //       so open-owner lookup and lifted emission succeed
    //     - 4905650628: Fake external `System.String` MUST NOT be accepted as `char[] -> string` target
    //     - 4905650640: Handle-backed `List[int32]` -> `sequence[int32]` is implicit (and #4321 preserved)
    //     - 4905650658: Legacy-only AreSameTypeIdentity fast path preserves exact identity
    //     - 4905650692: Annotated legacy `List<string?>` (NullabilityAnnotatedTypeSymbol) MUST NOT
    //       convert to handle-backed `IList[string]` (#4321 inner-nullability invariance)
    // -------------------------------------------------------------------------

    @Fact
    func Round7Regressions_MissingAssemblyHomonym_RawNullableSourceBox_FakeString_SeqAlias_And_AnnotatedLegacyList() {
        using let fixtureA = CSharpFixture(
            "#nullable enable\n" +
                "using System.Collections.Generic;\n" +
                "namespace R7Homonym {\n" +
                "    public class Widget {}\n" +
                "    public readonly struct SourceBox<T> {\n" +
                "        public readonly T Item;\n" +
                "        public SourceBox(T item) { Item = item; }\n" +
                "        public static implicit operator int(SourceBox<T> b) => 7;\n" +
                "    }\n" +
                "    public static class Signatures {\n" +
                "        public static void TakeNullableList(List<string?> xs) {}\n" +
                "    }\n" +
                "}\n",
            assemblyName: "R7AsmA"
        )
        using let fixtureB = CSharpFixture(
            "namespace R7Homonym { public class Widget {} }\n" + "namespace System { public class String {} }\n",
            assemblyName: "R7AsmB"
        )

        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        // Resolver A has ONLY R7AsmA (R7AsmB is intentionally absent from resolverA's image set!).
        using let resolverA = ReferenceResolver.WithReferences([]string{fixtureA.AssemblyPath})
        using let resolverB = ReferenceResolver.WithReferences([]string{fixtureB.AssemblyPath})

        let setA = resolverA.ImageSet!!
        let modA = setA.FindModule("R7AsmA")!!
        let widgetA = RequireType(modA, "R7Homonym.Widget")
        let sourceBoxDef = RequireType(modA, "R7Homonym.SourceBox`1")
        let listDefA = RequireWellKnown(setA, "System.Collections.Generic.List`1")
        let ilistDefA = RequireWellKnown(setA, "System.Collections.Generic.IList`1")
        let nullableDefA = RequireWellKnown(setA, "System.Nullable`1")
        let int32MetaA = RequireWellKnown(setA, "System.Int32")
        let stringMetaA = RequireWellKnown(setA, "System.String")
        let charMetaA = RequireWellKnown(setA, "System.Char")

        // Legacy B::R7Homonym.Widget from resolverB (absent from setA).
        Assert.True(resolverB.TryResolveType("R7Homonym.Widget", out var widgetBClr))
        let legacyWidgetB = ImportedTypeSymbol.Get(widgetBClr)
        Assert.True(resolverB.TryResolveType("System.Collections.Generic.List`1", out var listOpenBClr))
        let legacyListOfWidgetB = ImportedTypeSymbol.GetConstructed(
            listOpenBClr.MakeGenericType(widgetBClr),
            listOpenBClr,
            ImmutableArray.Create[TypeSymbol](legacyWidgetB)
        )
        let metaListOfWidgetA = setA.GetConstructed(listDefA, ImmutableArray.Create[TypeSymbol](widgetA))

        // 4905650593: missing-assembly legacy B::Widget MUST NOT match handle-backed A::Widget (direct or nested).
        Assert.False(ConversionMetadataHelpers.AreSameTypeIdentity(widgetA, legacyWidgetB))
        Assert.False(Conversion.Classify(widgetA, legacyWidgetB).Exists)
        Assert.False(Conversion.Classify(legacyWidgetB, widgetA).Exists)
        Assert.False(ConversionMetadataHelpers.AreSameTypeIdentity(metaListOfWidgetA, legacyListOfWidgetB))
        Assert.False(Conversion.Classify(metaListOfWidgetA, legacyListOfWidgetB).Exists)
        Assert.False(Conversion.Classify(legacyListOfWidgetB, metaListOfWidgetA).Exists)

        // 4905650628: fake external `R7AsmB::System.String` MUST NOT match `char[] -> string`.
        let setB = resolverB.ImageSet!!
        let modB = setB.FindModule("R7AsmB")!!
        let fakeExternalString = RequireType(modB, "System.String")
        let charSz = setA.GetArray(charMetaA)
        Assert.False(Conversion.Classify(charSz, fakeExternalString).Exists)
        Assert.True(Conversion.Classify(charSz, stringMetaA).IsExplicit)

        // 4905650640: handle-backed `List[int32]` -> `sequence[int32]` is implicit, and #4321 is preserved.
        let metaListInt = setA.GetConstructed(listDefA, ImmutableArray.Create[TypeSymbol](int32MetaA))
        let metaListStr = setA.GetConstructed(listDefA, ImmutableArray.Create[TypeSymbol](stringMetaA))
        let metaListNullStr = setA.GetConstructed(
            listDefA,
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringMetaA))
        )
        Assert.True(Conversion.Classify(metaListInt, SequenceTypeSymbol.Get(TypeSymbol.Int32)).IsImplicit)
        Assert.True(
            Conversion
                .Classify(metaListStr, SequenceTypeSymbol.Get(NullableTypeSymbol.Get(TypeSymbol.String)))
                .IsImplicit
        )
        Assert.False(Conversion.Classify(metaListNullStr, SequenceTypeSymbol.Get(TypeSymbol.String)).IsImplicit)

        // 4905650658: legacy-only identity fast path preserves exact identity.
        let legacyListInt = ImportedTypeSymbol.Get(typeof(List[int32]))
        let legacyEnumInt = ImportedTypeSymbol.Get(typeof(IEnumerable[int32]))
        Assert.True(
            ConversionMetadataHelpers.AreSameTypeIdentity(legacyListInt, ImportedTypeSymbol.Get(typeof(List[int32])))
        )
        Assert.False(ConversionMetadataHelpers.AreSameTypeIdentity(legacyListInt, legacyEnumInt))

        // 4905650692: NullabilityAnnotatedTypeSymbol carrying legacy `List<string?>` MUST NOT convert to
        // handle-backed `IList[string]` (#4321), while converting to handle-backed `IList[string?]` succeeds.
        Assert.True(resolverA.TryResolveType("R7Homonym.Signatures", out var sigClr))
        let takeMethod = sigClr.GetMethod("TakeNullableList")!!
        let annotatedListNullStr = ClrNullability.GetParameterTypeSymbol(takeMethod.GetParameters()[0])
        Assert.True(annotatedListNullStr.HasNullabilityAnnotation)
        let metaIListStr = setA.GetConstructed(ilistDefA, ImmutableArray.Create[TypeSymbol](stringMetaA))
        let metaIListNullStr = setA.GetConstructed(
            ilistDefA,
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringMetaA))
        )
        Assert.False(Conversion.Classify(annotatedListNullStr, metaIListStr).IsImplicit)
        Assert.True(Conversion.Classify(annotatedListNullStr, metaIListNullStr).IsImplicit)

        // 4905650609: raw metadata `Nullable<SourceBox[LocalPayload]>` -> `int32?` canonicalizes operand
        // so open-owner lookup, implicit applicability, and lifted PE emission all succeed.
        let baseProgram = BindProgram(
            "package ConsumerR7\n" +
                "public class LocalPayload { public var Id int32 }\n" +
                "public func Dummy() int32 -> 0\n",
            resolverA
        )
        let localPayload = baseProgram.Structs.Single((s StructSymbol) -> s.Name == "LocalPayload")
        let importCtx = CompilationImportContext(setA)
        let sourceBoxPayload = importCtx.GetConstructed(sourceBoxDef, ImmutableArray.Create[TypeSymbol](localPayload))
        let rawNullableSourceBox = importCtx.GetConstructed(
            nullableDefA,
            ImmutableArray.Create[TypeSymbol](sourceBoxPayload)
        )
        let nullableInt32 = NullableTypeSymbol.Get(TypeSymbol.Int32)
        Assert.False(rawNullableSourceBox.IsStatedNullable)
        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                rawNullableSourceBox,
                nullableInt32,
                allowExplicit: false,
                out var liftedBoxRes
            )
        )
        Assert.True(liftedBoxRes.IsLifted)
        Assert.True(
            ConversionMetadataHelpers.TryBridgeMetadataMethodToReflection(
                liftedBoxRes.OwnerType,
                liftedBoxRes.Method,
                resolverA,
                out var liftedBoxOpMethod
            )
        )
        Assert.True(
            BoundClrConversionCallExpression.CanApplyImplicitClrConversion(
                rawNullableSourceBox,
                nullableInt32,
                liftedBoxOpMethod
            )
        )
        let rawBoxParam = ParameterSymbol("nb", rawNullableSourceBox)
        let liftedBoxConv = BoundClrConversionCallExpression(
            nil,
            BoundVariableExpression(nil, rawBoxParam),
            liftedBoxOpMethod,
            nullableInt32
        )
        Assert.True(liftedBoxConv.IsLifted)
        Assert.True(liftedBoxConv.Source.Type.IsStatedNullable)

        let fnMap = ImmutableDictionary.CreateBuilder[FunctionSymbol, BoundBlockStatement]()
        fnMap.Add(
            FunctionSymbol("LiftRawSourceBox", ImmutableArray.Create(rawBoxParam), nullableInt32),
            BoundBlockStatement(nil, ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, liftedBoxConv)))
        )
        let emitProgram = BoundProgram(
            baseProgram.EntryPointPackage,
            baseProgram.Packages,
            baseProgram.Diagnostics,
            fnMap.ToImmutable(),
            entryPoint: nil,
            baseProgram.Statement,
            baseProgram.Structs
        )
        using let ms = MemoryStream()
        ReflectionMetadataEmitter.Emit(emitProgram, ms, references: resolverA, assemblyName: "ConsumerR7Emit")
        using let peReader = PEReader(ImmutableArray.Create(ms.ToArray()))
        let reader = peReader.GetMetadataReader()
        let liftOps = DecodeMethodOpcodes(peReader, reader, "LiftRawSourceBox")
        Assert.Contains(ILOpCode.Call, liftOps)
        Assert.Contains(ILOpCode.Newobj, liftOps)
        Assert.Contains(ILOpCode.Initobj, liftOps)
    }

    // -------------------------------------------------------------------------
    // 16. Round-8 Copilot review regressions:
    //     - 4905844194: Handle-backed `IEnumerable[string?] -> IList[string?]` checked cast rejected (#4321)
    //     - 4905844231: `WithReferences`-only lifted `Token? -> Widget[,]?` recognized & emits lifted IL
    //     - 4905844254: `A::Widget[]` vs legacy `SliceTypeSymbol(B::Widget)` rejected by `IsMetadataAssignableTo`
    //     - 4905844279: Legacy `B::Widget` (absent from image set A) rejected for `A::Meter(A::Widget)` operator
    //     - 4905844315: Lifted `WrapBox[LocalPayload]? -> WrapBox[WrapBox[LocalPayload]]?` selects target specialization
    //     - 4905844340: Result-wrapped `WrapBox[LocalPayload] -> WrapBox[WrapBox[LocalPayload]]?` selects target specialization
    // -------------------------------------------------------------------------

    @Fact
    func Round8Regressions_CheckedDowncast_RectArrayLift_WrappedHomonym_And_LiftedNestedWrapBox() {
        using let fixtureA = CSharpFixture(
            "#nullable enable\n" +
                "namespace R8Lib {\n" +
                "    public class Widget {}\n" +
                "    public readonly struct Token {\n" +
                "        public readonly int Id;\n" +
                "        public Token(int id) { Id = id; }\n" +
                "        public static implicit operator Widget[,](Token t) => new Widget[0, 0];\n" +
                "    }\n" +
                "    public readonly struct Meter {\n" +
                "        public static explicit operator Meter(Widget w) => new Meter();\n" +
                "    }\n" +
                "    public readonly struct WrapBox<T> {\n" +
                "        public readonly T Value;\n" +
                "        public WrapBox(T value) { Value = value; }\n" +
                "        public static implicit operator WrapBox<T>(T value) => new WrapBox<T>(value);\n" +
                "    }\n" +
                "}\n",
            assemblyName: "R8AsmA"
        )
        using let fixtureB = CSharpFixture("namespace R8Lib { public class Widget {} }\n", assemblyName: "R8AsmB")

        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolverA = ReferenceResolver.WithReferences([]string{fixtureA.AssemblyPath})
        using let resolverB = ReferenceResolver.WithReferences([]string{fixtureB.AssemblyPath})

        let setA = resolverA.ImageSet!!
        let modA = setA.FindModule("R8AsmA")!!
        let widgetA = RequireType(modA, "R8Lib.Widget")
        let tokenA = RequireType(modA, "R8Lib.Token")
        let meterA = RequireType(modA, "R8Lib.Meter")
        let wrapBoxDef = RequireType(modA, "R8Lib.WrapBox`1")
        let ienumDef = RequireWellKnown(setA, "System.Collections.Generic.IEnumerable`1")
        let ilistDef = RequireWellKnown(setA, "System.Collections.Generic.IList`1")
        let stringMeta = RequireWellKnown(setA, "System.String")

        // 4905844194: handle-backed `IEnumerable[string?] -> IList[string?]` checked cast MUST be rejected (#4321).
        let nullableString = NullableTypeSymbol.Get(stringMeta)
        let metaIEnumNullStr = setA.GetConstructed(ienumDef, ImmutableArray.Create[TypeSymbol](nullableString))
        let metaIListNullStr = setA.GetConstructed(ilistDef, ImmutableArray.Create[TypeSymbol](nullableString))
        Assert.True(Conversion.HasIncompatibleCheckedDowncastView(metaIEnumNullStr, metaIListNullStr))
        Assert.False(Conversion.HasCheckedReferenceConversion(metaIEnumNullStr, metaIListNullStr))

        // 4905844254: `A::Widget[]` vs legacy `SliceTypeSymbol(B::Widget)` MUST NOT be assignable when B is absent.
        Assert.True(resolverB.TryResolveType("R8Lib.Widget", out var widgetBClr))
        let legacyWidgetB = ImportedTypeSymbol.Get(widgetBClr)
        let widgetAArray = setA.GetArray(widgetA)
        let legacyWidgetBSlice = SliceTypeSymbol.Get(legacyWidgetB)
        Assert.False(ConversionMetadataHelpers.IsMetadataAssignableTo(widgetAArray, legacyWidgetBSlice))
        Assert.False(Conversion.Classify(widgetAArray, legacyWidgetBSlice).Exists)

        // 4905844279: legacy `B::Widget` MUST NOT match `A::Meter.op_Explicit(A::Widget)`.
        Assert.False(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                legacyWidgetB,
                meterA,
                allowExplicit: true,
                out _
            )
        )
        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(widgetA, meterA, allowExplicit: true, out _)
        )

        // 4905844231: `WithReferences`-only lifted `Token? -> Widget[,]?` succeeds and emits lifted IL.
        let nullableToken = NullableTypeSymbol.Get(tokenA)
        let nullableWidget2D = NullableTypeSymbol.Get(RectangularArrayTypeSymbol.Get(widgetA, 2))
        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                nullableToken,
                nullableWidget2D,
                allowExplicit: false,
                out var tok2DRes
            )
        )
        Assert.True(tok2DRes.IsLifted)
        Assert.True(
            ConversionMetadataHelpers.TryBridgeMetadataMethodToReflection(
                tok2DRes.OwnerType,
                tok2DRes.Method,
                resolverA,
                out var tok2DOp
            )
        )
        Assert.True(
            BoundClrConversionCallExpression.CanApplyImplicitClrConversion(nullableToken, nullableWidget2D, tok2DOp)
        )
        let tokParam = ParameterSymbol("t", nullableToken)
        let liftedTok2D = BoundClrConversionCallExpression(
            nil,
            BoundVariableExpression(nil, tokParam),
            tok2DOp,
            nullableWidget2D
        )
        Assert.True(liftedTok2D.IsLifted)

        // 4905844315 & 4905844340: source-defined `LocalPayload` in lifted `WrapBox[LocalPayload]? -> WrapBox[WrapBox[LocalPayload]]?`
        // AND result-wrapped `WrapBox[LocalPayload] -> WrapBox[WrapBox[LocalPayload]]?`.
        let baseProgram = BindProgram(
            "package ConsumerR8\n" +
                "public class LocalPayload { public var Id int32 }\n" +
                "public func Dummy() int32 -> 0\n",
            resolverA
        )
        let localPayload = baseProgram.Structs.Single((s StructSymbol) -> s.Name == "LocalPayload")
        let importCtx = CompilationImportContext(setA)
        let wrapPayload = importCtx.GetConstructed(wrapBoxDef, ImmutableArray.Create[TypeSymbol](localPayload))
        let wrapWrapPayload = importCtx.GetConstructed(wrapBoxDef, ImmutableArray.Create[TypeSymbol](wrapPayload))
        let nullableWrapPayload = NullableTypeSymbol.Get(wrapPayload)
        let nullableWrapWrapPayload = NullableTypeSymbol.Get(wrapWrapPayload)

        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                nullableWrapPayload,
                nullableWrapWrapPayload,
                allowExplicit: false,
                out var liftedWrapRes
            )
        )
        Assert.True(liftedWrapRes.IsLifted)
        Assert.True(
            ConversionMetadataHelpers.TryBridgeMetadataMethodToReflection(
                liftedWrapRes.OwnerType,
                liftedWrapRes.Method,
                resolverA,
                out var wrapOp
            )
        )
        Assert.True(
            BoundClrConversionCallExpression.CanApplyImplicitClrConversion(
                nullableWrapPayload,
                nullableWrapWrapPayload,
                wrapOp
            )
        )
        Assert.True(
            BoundClrConversionCallExpression.CanApplyImplicitClrConversion(wrapPayload, nullableWrapWrapPayload, wrapOp)
        )

        let liftedWrapParam = ParameterSymbol("nw", nullableWrapPayload)
        let liftedWrapConv = BoundClrConversionCallExpression(
            nil,
            BoundVariableExpression(nil, liftedWrapParam),
            wrapOp,
            nullableWrapWrapPayload
        )
        Assert.True(liftedWrapConv.IsLifted)

        let directWrapParam = ParameterSymbol("w", wrapPayload)
        let wrappedWrapConv = BoundClrConversionCallExpression(
            nil,
            BoundVariableExpression(nil, directWrapParam),
            wrapOp,
            nullableWrapWrapPayload
        )
        Assert.False(wrappedWrapConv.IsLifted)

        let fnMap = ImmutableDictionary.CreateBuilder[FunctionSymbol, BoundBlockStatement]()
        fnMap.Add(
            FunctionSymbol("LiftTok2D", ImmutableArray.Create(tokParam), nullableWidget2D),
            BoundBlockStatement(nil, ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, liftedTok2D)))
        )
        fnMap.Add(
            FunctionSymbol("LiftNestedWrapBox", ImmutableArray.Create(liftedWrapParam), nullableWrapWrapPayload),
            BoundBlockStatement(nil, ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, liftedWrapConv)))
        )
        fnMap.Add(
            FunctionSymbol("WrapNestedWrapBox", ImmutableArray.Create(directWrapParam), nullableWrapWrapPayload),
            BoundBlockStatement(nil, ImmutableArray.Create[BoundStatement](BoundReturnStatement(nil, wrappedWrapConv)))
        )
        let emitProgram = BoundProgram(
            baseProgram.EntryPointPackage,
            baseProgram.Packages,
            baseProgram.Diagnostics,
            fnMap.ToImmutable(),
            entryPoint: nil,
            baseProgram.Statement,
            baseProgram.Structs
        )
        using let ms = MemoryStream()
        ReflectionMetadataEmitter.Emit(emitProgram, ms, references: resolverA, assemblyName: "ConsumerR8Emit")
        using let peReader = PEReader(ImmutableArray.Create(ms.ToArray()))
        let reader = peReader.GetMetadataReader()

        let tok2DOps = DecodeMethodOpcodes(peReader, reader, "LiftTok2D")
        Assert.Contains(ILOpCode.Call, tok2DOps)
        Assert.Contains(ILOpCode.Ldnull, tok2DOps)

        let liftNestedOps = DecodeMethodOpcodes(peReader, reader, "LiftNestedWrapBox")
        Assert.Contains(ILOpCode.Call, liftNestedOps)
        Assert.Contains(ILOpCode.Newobj, liftNestedOps)
        Assert.Contains(ILOpCode.Initobj, liftNestedOps)

        let wrapNestedOps = DecodeMethodOpcodes(peReader, reader, "WrapNestedWrapBox")
        Assert.Contains(ILOpCode.Call, wrapNestedOps)
        Assert.Contains(ILOpCode.Newobj, wrapNestedOps)
        Assert.DoesNotContain(ILOpCode.Initobj, wrapNestedOps)
    }

    // -------------------------------------------------------------------------
    // 17. Round-9 Copilot review regressions (both shared root causes):
    //     - 4906003367: External fake `System.ICloneable` rejected for array conversions
    //     - 4906003391: External fake `System.Collections.Generic.IList<T>` rejected for SZ-array conversions
    //     - 4906003406: `IEnumerable[A::Widget]` vs `sequence[B::Widget]` (B absent) rejected
    //     - 4906003434: Legacy `List[A::Widget?]` -> handle-backed `IList[A::Widget]` rejected (#4321)
    //     - 4906003455: Legacy `ImportedTypeSymbol(B::Widget[])` vs `A::Widget[]` (B absent) rejected
    //     - 4906003480: `map[B::Widget, int32]` -> handle-backed `IDictionary[A::Widget, int32]` rejected
    // -------------------------------------------------------------------------

    @Fact
    func Round9Regressions_CoreLibArrayInterfaces_And_VerifiedNullabilityPreservingNormalization() {
        using let fixtureA = CSharpFixture("namespace R9Lib { public class Widget {} }\n", assemblyName: "R9AsmA")
        using let fixtureB = CSharpFixture(
            "namespace R9Lib { public class Widget {} }\n" +
                "namespace System { public interface ICloneable {} }\n" +
                "namespace System.Collections.Generic { public interface IList<T> {} }\n",
            assemblyName: "R9AsmB"
        )

        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolverA = ReferenceResolver.WithReferences([]string{fixtureA.AssemblyPath})
        using let resolverB = ReferenceResolver.WithReferences([]string{fixtureB.AssemblyPath})

        let setA = resolverA.ImageSet!!
        let modA = setA.FindModule("R9AsmA")!!
        let widgetA = RequireType(modA, "R9Lib.Widget")
        let int32Meta = RequireWellKnown(setA, "System.Int32")
        let ienumDef = RequireWellKnown(setA, "System.Collections.Generic.IEnumerable`1")
        let ilistDef = RequireWellKnown(setA, "System.Collections.Generic.IList`1")
        let idictDef = RequireWellKnown(setA, "System.Collections.Generic.IDictionary`2")
        let icloneableCore = RequireWellKnown(setA, "System.ICloneable")

        let setB = resolverB.ImageSet!!
        let modB = setB.FindModule("R9AsmB")!!
        let int32MetaB = RequireWellKnown(setB, "System.Int32")
        let fakeICloneable = RequireType(modB, "System.ICloneable")
        let fakeGenericIListDef = RequireType(modB, "System.Collections.Generic.IList`1")
        let fakeGenericIListInt = setB.GetConstructed(
            fakeGenericIListDef,
            ImmutableArray.Create[TypeSymbol](int32MetaB)
        )
        let intArray = setA.GetArray(int32Meta)
        let coreIListInt = setA.GetConstructed(ilistDef, ImmutableArray.Create[TypeSymbol](int32Meta))

        // 4906003367: external fake `System.ICloneable` MUST NOT match array supertype interfaces.
        Assert.False(ConversionMetadataHelpers.IsElementIndependentArrayInterface(fakeICloneable))
        Assert.False(Conversion.Classify(intArray, fakeICloneable).Exists)
        Assert.True(ConversionMetadataHelpers.IsElementIndependentArrayInterface(icloneableCore))
        Assert.True(Conversion.Classify(intArray, icloneableCore).IsImplicit)

        // 4906003391: external fake `System.Collections.Generic.IList<T>` MUST NOT match SZ-array generic interfaces.
        Assert.False(Conversion.Classify(intArray, fakeGenericIListInt).Exists)
        Assert.True(Conversion.Classify(intArray, coreIListInt).IsImplicit)

        // Legacy types from resolverB (absent from setA) and resolverA (present in setA).
        Assert.True(resolverB.TryResolveType("R9Lib.Widget", out var widgetBClr))
        let legacyWidgetB = ImportedTypeSymbol.Get(widgetBClr)
        let legacyWidgetBArray = ImportedTypeSymbol.Get(widgetBClr.MakeArrayType())

        // 4906003406: `IEnumerable[A::Widget]` vs `sequence[B::Widget]` (B absent from setA) MUST NOT be identical or implicit.
        let metaIEnumWidgetA = setA.GetConstructed(ienumDef, ImmutableArray.Create[TypeSymbol](widgetA))
        let seqWidgetB = SequenceTypeSymbol.Get(legacyWidgetB)
        Assert.False(ConversionMetadataHelpers.AreSameTypeIdentity(metaIEnumWidgetA, seqWidgetB))
        Assert.False(Conversion.Classify(metaIEnumWidgetA, seqWidgetB).IsImplicit)
        Assert.False(Conversion.Classify(seqWidgetB, metaIEnumWidgetA).IsImplicit)

        // 4906003434: legacy `List[A::Widget?]` MUST NOT convert to handle-backed `IList[A::Widget]` (#4321),
        // while `List[A::Widget?]` -> handle-backed `IList[A::Widget?]` succeeds.
        Assert.True(resolverA.TryResolveType("R9Lib.Widget", out var widgetAClr))
        Assert.True(resolverA.TryResolveType("System.Collections.Generic.List`1", out var listOpenAClr))
        let legacyWidgetA = ImportedTypeSymbol.Get(widgetAClr)
        let legacyListNullableWidgetA = ImportedTypeSymbol.GetConstructed(
            listOpenAClr.MakeGenericType(widgetAClr),
            listOpenAClr,
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(legacyWidgetA))
        )
        let metaIListWidgetA = setA.GetConstructed(ilistDef, ImmutableArray.Create[TypeSymbol](widgetA))
        let metaIListNullableWidgetA = setA.GetConstructed(
            ilistDef,
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(widgetA))
        )
        Assert.False(Conversion.Classify(legacyListNullableWidgetA, metaIListWidgetA).IsImplicit)
        Assert.True(Conversion.Classify(legacyListNullableWidgetA, metaIListNullableWidgetA).IsImplicit)

        // 4906003455: legacy `ImportedTypeSymbol(B::Widget[])` vs handle-backed `A::Widget[]` (B absent) MUST NOT match.
        let metaWidgetAArray = setA.GetArray(widgetA)
        Assert.False(ConversionMetadataHelpers.IsMetadataAssignableTo(legacyWidgetBArray, metaWidgetAArray))
        Assert.False(ConversionMetadataHelpers.IsMetadataAssignableTo(metaWidgetAArray, legacyWidgetBArray))
        Assert.False(ConversionMetadataHelpers.AreSameTypeIdentity(legacyWidgetBArray, metaWidgetAArray))
        Assert.False(Conversion.Classify(legacyWidgetBArray, metaWidgetAArray).Exists)
        Assert.False(Conversion.Classify(metaWidgetAArray, legacyWidgetBArray).Exists)

        // 4906003480: `map[B::Widget, int32]` -> handle-backed `IDictionary[A::Widget, int32]` (B absent) MUST NOT be implicit.
        let mapWidgetB = MapTypeSymbol.Get(legacyWidgetB, TypeSymbol.Int32)
        let metaIDictWidgetA = setA.GetConstructed(idictDef, ImmutableArray.Create[TypeSymbol](widgetA, int32Meta))
        Assert.Empty(ConversionMetadataHelpers.EnumerateMetadataSupertypeArguments(mapWidgetB, idictDef))
        Assert.False(Conversion.Classify(mapWidgetB, metaIDictWidgetA).IsImplicit)
    }

    // -------------------------------------------------------------------------
    // 18. Round-10 Copilot review regressions:
    //     - 4906220716: Path-scoped cycle guard + memo preserves shared annotated `List<string?>` in 2nd slot
    //     - 4906220741: Source class implementing legacy `B::IFoo` (B absent) rejected for `A::IFoo`
    //     - 4906220756: `ConstructRankOneNonSzArray(int32)` (`int32[*]`) -> handle-backed `System.Array` succeeds
    //     - 4906220771: Legacy annotated `string?[]` rejected for handle-backed `IEnumerable[string]` (#4321)
    //     - 4906220786: Handle-backed `ref struct` with `PointerState?` field reports retargetable referent
    // -------------------------------------------------------------------------

    @Fact
    func Round10Regressions_MemoizedDag_SourceImplHomonym_NonSzArrayUpcast_AnnotatedArray_And_NullablePtrRefStruct() {
        using let fixtureA = CSharpFixture(
            "#nullable enable\n" +
                "using System.Collections.Generic;\n" +
                "namespace R10Lib {\n" +
                "    public interface IFoo {}\n" +
                "    public static class Signatures {\n" +
                "        public static void TakeNullableList(List<string?> xs) {}\n" +
                "        public static void TakeNullableArray(string?[] xs) {}\n" +
                "    }\n" +
                "    public unsafe struct PointerState { public int* Ptr; }\n" +
                "    public struct PlainState { public int Val; }\n" +
                "    public ref struct HolderWithNullablePtr { public PointerState? State; }\n" +
                "    public ref struct HolderWithNullablePlain { public PlainState? State; }\n" +
                "}\n",
            assemblyName: "R10AsmA",
            allowUnsafe: true
        )
        using let fixtureB = CSharpFixture("namespace R10Lib { public interface IFoo {} }\n", assemblyName: "R10AsmB")

        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolverA = ReferenceResolver.WithReferences([]string{fixtureA.AssemblyPath})
        using let resolverB = ReferenceResolver.WithReferences([]string{fixtureB.AssemblyPath})

        let setA = resolverA.ImageSet!!
        let modA = setA.FindModule("R10AsmA")!!
        let ifooA = RequireType(modA, "R10Lib.IFoo")
        let holderWithNullablePtr = RequireType(modA, "R10Lib.HolderWithNullablePtr")
        let holderWithNullablePlain = RequireType(modA, "R10Lib.HolderWithNullablePlain")
        let stringMeta = RequireWellKnown(setA, "System.String")
        let arrayBaseMeta = RequireWellKnown(setA, "System.Array")
        let listDef = RequireWellKnown(setA, "System.Collections.Generic.List`1")
        let ienumDef = RequireWellKnown(setA, "System.Collections.Generic.IEnumerable`1")
        let idictDef = RequireWellKnown(setA, "System.Collections.Generic.IDictionary`2")

        // 4906220716: shared `NullabilityAnnotatedTypeSymbol` (`List<string?>`) in BOTH slots of
        // `Dictionary<List<string?>, List<string?>>` must preserve `?` in the 2nd slot too.
        Assert.True(resolverA.TryResolveType("R10Lib.Signatures", out var sigClr))
        let sharedAnnotatedListNullStr = ClrNullability.GetParameterTypeSymbol(
            sigClr.GetMethod("TakeNullableList")!!.GetParameters()[0]
        )
        Assert.True(sharedAnnotatedListNullStr.HasNullabilityAnnotation)
        Assert.True(resolverA.TryResolveType("System.Collections.Generic.Dictionary`2", out var dictOpenClr))
        let listStrClr = sharedAnnotatedListNullStr.ClrType!!
        let legacyDictShared = ImportedTypeSymbol.GetConstructed(
            dictOpenClr.MakeGenericType(listStrClr, listStrClr),
            dictOpenClr,
            ImmutableArray.Create[TypeSymbol](sharedAnnotatedListNullStr, sharedAnnotatedListNullStr)
        )
        let metaListNullStr = setA.GetConstructed(
            listDef,
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringMeta))
        )
        let metaListStr = setA.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](stringMeta))
        let metaIDictBadSecondSlot = setA.GetConstructed(
            idictDef,
            ImmutableArray.Create[TypeSymbol](metaListNullStr, metaListStr)
        )
        let metaIDictMatchingBoth = setA.GetConstructed(
            idictDef,
            ImmutableArray.Create[TypeSymbol](metaListNullStr, metaListNullStr)
        )
        Assert.False(Conversion.Classify(legacyDictShared, metaIDictBadSecondSlot).IsImplicit)
        Assert.True(Conversion.Classify(legacyDictShared, metaIDictMatchingBoth).IsImplicit)

        // 4906220741: source class implementing legacy `B::R10Lib.IFoo` (absent from setA) MUST NOT match `A::R10Lib.IFoo`.
        let programB = BindProgram(
            "package ConsumerR10\n" +
                "import R10Lib\n" +
                "public class LocalImpl : IFoo {}\n" +
                "public func Dummy() int32 -> 0\n",
            resolverB
        )
        let localImpl = programB.Structs.Single((s StructSymbol) -> s.Name == "LocalImpl")
        Assert.NotEmpty(localImpl.ImplementedClrInterfaces)
        Assert.False(ConversionMetadataHelpers.IsMetadataAssignableTo(localImpl, ifooA))
        Assert.False(Conversion.Classify(localImpl, ifooA).IsImplicit)

        // 4906220756: `ConstructRankOneNonSzArray(int32)` (`int32[*]`) converts implicitly to handle-backed `System.Array`.
        let intNonSz = MemberLookup.ConstructRankOneNonSzArray(TypeSymbol.Int32, typeof(int32))
        Assert.True(ConversionMetadataHelpers.IsMetadataAssignableTo(intNonSz, arrayBaseMeta))
        Assert.True(Conversion.Classify(intNonSz, arrayBaseMeta).IsImplicit)

        // 4906220771: legacy annotated `string?[]` MUST NOT convert to handle-backed `IEnumerable[string]` (#4321),
        // while converting to handle-backed `IEnumerable[string?]` succeeds.
        let annotatedNullStrArr = ClrNullability.GetParameterTypeSymbol(
            sigClr.GetMethod("TakeNullableArray")!!.GetParameters()[0]
        )
        Assert.True(annotatedNullStrArr.HasNullabilityAnnotation)
        let metaIEnumStr = setA.GetConstructed(ienumDef, ImmutableArray.Create[TypeSymbol](stringMeta))
        let metaIEnumNullStr = setA.GetConstructed(
            ienumDef,
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringMeta))
        )
        Assert.False(Conversion.Classify(annotatedNullStrArr, metaIEnumStr).IsImplicit)
        Assert.True(Conversion.Classify(annotatedNullStrArr, metaIEnumNullStr).IsImplicit)

        // 4906220786: handle-backed `ref struct` containing `PointerState?` holds a retargetable referent,
        // while `PlainState?` does not.
        Assert.Null(holderWithNullablePtr.ClrType)
        Assert.Null(holderWithNullablePlain.ClrType)
        Assert.True(RefCapabilities.CanHoldRetargetableReferent(holderWithNullablePtr))
        Assert.False(RefCapabilities.CanHoldRetargetableReferent(holderWithNullablePlain))
    }

    // -------------------------------------------------------------------------
    // 19. Round-11 Copilot review regressions:
    //     - 4906419221: External fake `System.Int32` / `System.Int16` rejected for numeric, lifted nullable,
    //       enum, and function return-widening conversions
    //     - 4906419272: Handle-backed `Box[legacy B::Widget].op_Implicit(T)` rejects legacy `A::Widget`
    //       and accepts only matching `B::Widget`
    // -------------------------------------------------------------------------

    @Fact
    func Round11Regressions_FakeExternalSystemNumeric_And_LegacyOperatorSlotMvidIsolation() {
        using let fixtureA = CSharpFixture(
            "namespace R11Lib {\n" +
                "    public class Widget {}\n" +
                "    public enum Color { Red = 1 }\n" +
                "    public readonly struct Box<T> {\n" +
                "        public readonly T Value;\n" +
                "        public Box(T value) { Value = value; }\n" +
                "        public static implicit operator Box<T>(T value) => new Box<T>(value);\n" +
                "    }\n" +
                "}\n",
            assemblyName: "R11AsmA"
        )
        using let fixtureB = CSharpFixture(
            "namespace R11Lib { public class Widget {} }\n" +
                "namespace System {\n" +
                "    public class Int32 {}\n" +
                "    public struct Int16 {}\n" +
                "}\n",
            assemblyName: "R11AsmB"
        )

        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolverA = ReferenceResolver.WithReferences([]string{fixtureA.AssemblyPath})
        using let resolverB = ReferenceResolver.WithReferences([]string{fixtureB.AssemblyPath})

        let setA = resolverA.ImageSet!!
        let modA = setA.FindModule("R11AsmA")!!
        let colorEnum = RequireType(modA, "R11Lib.Color")
        let boxDef = RequireType(modA, "R11Lib.Box`1")
        let coreInt32 = RequireWellKnown(setA, "System.Int32")

        let setB = resolverB.ImageSet!!
        let modB = setB.FindModule("R11AsmB")!!
        let fakeInt32Class = RequireType(modB, "System.Int32")
        let fakeInt16Struct = RequireType(modB, "System.Int16")

        // 4906419221: external fake `System.Int32` / `System.Int16` MUST NOT be treated as numeric primitives.
        Assert.False(Conversion.Classify(fakeInt32Class, TypeSymbol.Int64).Exists)
        Assert.False(Conversion.Classify(TypeSymbol.Int32, fakeInt32Class).Exists)
        Assert.False(
            Conversion
                .Classify(NullableTypeSymbol.Get(fakeInt16Struct), NullableTypeSymbol.Get(TypeSymbol.Int64))
                .Exists
        )
        Assert.False(Conversion.Classify(colorEnum, fakeInt32Class).Exists)
        Assert.False(Conversion.Classify(fakeInt32Class, colorEnum).Exists)
        let fnFakeInt32 = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, fakeInt32Class)
        let fnInt64 = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, TypeSymbol.Int64)
        Assert.False(Conversion.Classify(fnFakeInt32, fnInt64).Exists)
        Assert.True(Conversion.Classify(coreInt32, TypeSymbol.Int64).IsImplicit)

        // 4906419272: `Box[legacy B::Widget].op_Implicit(T)` MUST reject legacy `A::Widget` and accept `B::Widget`.
        Assert.True(resolverA.TryResolveType("R11Lib.Widget", out var widgetAClr))
        Assert.True(resolverB.TryResolveType("R11Lib.Widget", out var widgetBClr))
        let legacyWidgetA = ImportedTypeSymbol.Get(widgetAClr)
        let legacyWidgetB = ImportedTypeSymbol.Get(widgetBClr)
        let importCtx = CompilationImportContext(setA)
        let boxOfLegacyB = importCtx.GetConstructed(boxDef, ImmutableArray.Create[TypeSymbol](legacyWidgetB))

        Assert.False(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                legacyWidgetA,
                boxOfLegacyB,
                allowExplicit: false,
                out _
            )
        )
        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                legacyWidgetB,
                boxOfLegacyB,
                allowExplicit: false,
                out _
            )
        )
    }

    // -------------------------------------------------------------------------
    // 20. Round-12 Copilot review regressions:
    //     - 4906569541: Reflected generic parameters `TKey` != `TValue` and `List<TKey>` != `List<TValue>`
    //     - 4906569569: Legacy `Nullable<B::WidgetStruct>` (B absent) rejected against `Nullable<A::WidgetStruct>`
    //     - 4906569599: `ValueTask` from `System.Threading.Tasks.Extensions` accepted while unrelated fake rejected
    // -------------------------------------------------------------------------

    @Fact
    func Round12Regressions_ReflectedGenericParams_LegacyNullableHomonym_And_DownlevelValueTask() {
        // 4906569541: Distinct reflected generic parameters have `FullName == nil` and MUST NOT compare equal.
        let dictOpen = typeof(Dictionary[_, _])
        let dictParams = dictOpen.GetGenericArguments()
        let tKeySym = ImportedTypeSymbol.Get(dictParams[0])
        let tValSym = ImportedTypeSymbol.Get(dictParams[1])
        let listOfTKey = ImportedTypeSymbol.Get(typeof(List[_]).MakeGenericType(dictParams[0]))
        let listOfTVal = ImportedTypeSymbol.Get(typeof(List[_]).MakeGenericType(dictParams[1]))
        Assert.True(ConversionMetadataHelpers.AreSameTypeIdentity(tKeySym, ImportedTypeSymbol.Get(dictParams[0])))
        Assert.False(ConversionMetadataHelpers.AreSameTypeIdentity(tKeySym, tValSym))
        Assert.False(ConversionMetadataHelpers.AreSameTypeIdentity(listOfTKey, listOfTVal))
        Assert.False(Conversion.Classify(listOfTKey, listOfTVal).IsIdentity)

        using let fixtureA = CSharpFixture(
            "namespace R12Lib {\n" +
                "    public struct WidgetStruct { public int X; }\n" +
                "    public readonly struct Box {\n" +
                "        public static implicit operator Box(WidgetStruct? w) => new Box();\n" +
                "    }\n" +
                "}\n",
            assemblyName: "R12AsmA"
        )
        using let fixtureB = CSharpFixture(
            "namespace R12Lib { public struct WidgetStruct { public int X; } }\n" +
                "namespace System.Threading.Tasks { public struct ValueTask {} }\n",
            assemblyName: "R12AsmB"
        )
        using let fixtureTaskExt = CSharpFixture(
            "namespace System.Threading.Tasks { public struct ValueTask {} }\n",
            assemblyName: "System.Threading.Tasks.Extensions"
        )

        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolverA = ReferenceResolver.WithReferences([]string{fixtureA.AssemblyPath})
        using let resolverB = ReferenceResolver.WithReferences([]string{fixtureB.AssemblyPath})
        using let resolverExt = ReferenceResolver.WithReferences([]string{fixtureTaskExt.AssemblyPath})

        let setA = resolverA.ImageSet!!
        let modA = setA.FindModule("R12AsmA")!!
        let widgetStructA = RequireType(modA, "R12Lib.WidgetStruct")
        let boxA = RequireType(modA, "R12Lib.Box")
        let nullableDefA = RequireWellKnown(setA, "System.Nullable`1")
        let metaNullableWidgetA = setA.GetConstructed(nullableDefA, ImmutableArray.Create[TypeSymbol](widgetStructA))

        // 4906569569: legacy `Nullable<B::WidgetStruct>` (B absent from setA) MUST NOT normalize to `Nullable<A::WidgetStruct>`.
        Assert.True(resolverB.TryResolveType("R12Lib.WidgetStruct", out var widgetBClr))
        Assert.True(resolverB.TryResolveType("System.Nullable`1", out var nullableBOpenClr))
        let legacyNullableWidgetB = ImportedTypeSymbol.Get(nullableBOpenClr.MakeGenericType(widgetBClr))
        Assert.False(ConversionMetadataHelpers.IsMetadataAssignableTo(legacyNullableWidgetB, metaNullableWidgetA))
        Assert.False(ConversionMetadataHelpers.AreSameTypeIdentity(legacyNullableWidgetB, metaNullableWidgetA))
        Assert.False(Conversion.Classify(legacyNullableWidgetB, metaNullableWidgetA).Exists)
        Assert.False(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                legacyNullableWidgetB,
                boxA,
                allowExplicit: false,
                out _
            )
        )
        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                metaNullableWidgetA,
                boxA,
                allowExplicit: false,
                out _
            )
        )

        // 4906569599: `ValueTask` from `System.Threading.Tasks.Extensions` is accepted by `await using`
        // (and `IsWellKnownValueTaskType`), while unrelated `R12AsmB::ValueTask` is rejected.
        let extAsyncDisposeProg = BindProgram(
            "package ConsumerR12Ext\n" +
                "import System.Threading.Tasks\n" +
                "public class ExtRes {\n" +
                "    public func DisposeAsync() ValueTask -> default(ValueTask)\n" +
                "}\n" +
                "public async func UseExt() Task {\n" +
                "    await using let r = ExtRes()\n" +
                "}\n",
            resolverExt
        )
        Assert.DoesNotContain(extAsyncDisposeProg.Diagnostics, (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
    }

    // -------------------------------------------------------------------------
    // 21. Round-13 Copilot review regressions:
    //     - 4907074767: `map[T, int32]` (in-scope type param T) rejects unrelated external
    //       `System.Collections.Generic.IDictionary<T, int32>` while accepting corelib `IDictionary<T, int32>`
    //     - 4907074790: Inherited base & interface nullability preserved across `Rows<T> : List<string?>`,
    //       `IStrings : IEnumerable<string?>`, and transitive `IStringsChild : IStrings` (#4321)
    // -------------------------------------------------------------------------

    @Fact
    func Round13Regressions_MapExternalIDictionary_And_InheritedBaseInterfaceNullability() {
        using let fixtureA = CSharpFixture(
            "#nullable enable\n" +
                "using System.Collections.Generic;\n" +
                "namespace R13Lib {\n" +
                "    public class Rows<T> : List<string?> {}\n" +
                "    public interface IStrings : IEnumerable<string?> {}\n" +
                "    public interface IStringsChild : IStrings {}\n" +
                "}\n",
            assemblyName: "R13AsmA"
        )
        using let fixtureFakeDict = CSharpFixture(
            "namespace System.Collections.Generic {\n" + "    public interface IDictionary<TKey, TValue> {}\n" + "}\n",
            assemblyName: "R13FakeDictAsm"
        )

        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolverA = ReferenceResolver.WithReferences([]string{fixtureA.AssemblyPath})
        using let resolverFake = ReferenceResolver.WithReferences([]string{fixtureFakeDict.AssemblyPath})

        let setA = resolverA.ImageSet!!
        let modA = setA.FindModule("R13AsmA")!!
        let rowsDef = RequireType(modA, "R13Lib.Rows`1")
        let iStrings = RequireType(modA, "R13Lib.IStrings")
        let iStringsChild = RequireType(modA, "R13Lib.IStringsChild")
        let listDef = RequireWellKnown(setA, "System.Collections.Generic.List`1")
        let ienumDef = RequireWellKnown(setA, "System.Collections.Generic.IEnumerable`1")
        let idictDef = RequireWellKnown(setA, "System.Collections.Generic.IDictionary`2")
        let int32Meta = RequireWellKnown(setA, "System.Int32")
        let stringMeta = RequireWellKnown(setA, "System.String")

        // 4907074767: `map[T, int32]` with in-scope `T` MUST reject external `R13FakeDictAsm::IDictionary<T, int32>`
        // while accepting core-library `IDictionary<T, int32>`.
        let tpProgram = BindProgram("package ConsumerR13\npublic func Dummy[T](x T) T -> x\n", resolverA)
        let tp = tpProgram.Functions.Keys.Single((f FunctionSymbol) -> f.Name == "Dummy").TypeParameters[0]
        let openMap = MapTypeSymbol.Get(tp, TypeSymbol.Int32)
        let setFake = resolverFake.ImageSet!!
        let fakeIDictDef = RequireType(
            setFake.FindModule("R13FakeDictAsm")!!,
            "System.Collections.Generic.IDictionary`2"
        )
        let fakeCtx = CompilationImportContext(setFake)
        let fakeIDictOfTInt = fakeCtx.GetConstructed(
            fakeIDictDef,
            ImmutableArray.Create[TypeSymbol](tp, TypeSymbol.Int32)
        )
        let coreCtx = CompilationImportContext(setA)
        let coreIDictOfTInt = coreCtx.GetConstructed(idictDef, ImmutableArray.Create[TypeSymbol](tp, TypeSymbol.Int32))

        Assert.False(Conversion.Classify(openMap, fakeIDictOfTInt).IsImplicit)
        Assert.True(Conversion.Classify(openMap, coreIDictOfTInt).IsImplicit)

        // 4907074790: inherited base (`Rows<T> : List<string?>`) and interface (`IStrings : IEnumerable<string?>`,
        // `IStringsChild : IStrings`) preserve nullable element annotations during hierarchy projection.
        let rowsOfInt = setA.GetConstructed(rowsDef, ImmutableArray.Create[TypeSymbol](int32Meta))
        let metaListStr = setA.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](stringMeta))
        let metaListNullStr = setA.GetConstructed(
            listDef,
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringMeta))
        )
        let metaIEnumStr = setA.GetConstructed(ienumDef, ImmutableArray.Create[TypeSymbol](stringMeta))
        let metaIEnumNullStr = setA.GetConstructed(
            ienumDef,
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringMeta))
        )

        Assert.False(Conversion.Classify(rowsOfInt, metaListStr).IsImplicit)
        Assert.True(Conversion.Classify(rowsOfInt, metaListNullStr).IsImplicit)
        Assert.False(Conversion.Classify(rowsOfInt, metaIEnumStr).IsImplicit)
        Assert.True(Conversion.Classify(rowsOfInt, metaIEnumNullStr).IsImplicit)

        Assert.False(Conversion.Classify(iStrings, metaIEnumStr).IsImplicit)
        Assert.True(Conversion.Classify(iStrings, metaIEnumNullStr).IsImplicit)
        Assert.False(Conversion.Classify(iStringsChild, metaIEnumStr).IsImplicit)
        Assert.True(Conversion.Classify(iStringsChild, metaIEnumNullStr).IsImplicit)
    }

    // -------------------------------------------------------------------------
    // 22. Round-14 Copilot review regressions:
    //     - 4907246431: `SymbolMatchesReflectionType` uses `AreSameReflectionTypeStrict` so handle-backed
    //       `Box[legacy A::Widget]` / `Box[legacy List<A::Widget>]` / `Box[legacy A::Widget[]]` never match
    //       reflected `Box<B::Widget>` / `Box<List<B::Widget>>` / `Box<B::Widget[]>`
    //     - 4907246467: Source class deriving from `WithReferences`-only handle-backed base with pattern
    //       `Dispose()` / `DisposeAsync()` binds cleanly in `using` and `await using`
    // -------------------------------------------------------------------------

    @Fact
    func Round14Regressions_SymbolMatchesStrictNestedLegacy_And_WithReferencesInheritedPatternDispose() {
        using let fixtureA = CSharpFixture(
            "using System.Threading.Tasks;\n" +
                "namespace R14Lib {\n" +
                "    public class Widget {}\n" +
                "    public class Box<T> {}\n" +
                "    public class SyncBase { public void Dispose() {} }\n" +
                "    public class AsyncBase { public ValueTask DisposeAsync() => default; }\n" +
                "}\n",
            assemblyName: "R14AsmA"
        )
        using let fixtureB = CSharpFixture(
            "namespace R14Lib {\n" + "    public class Widget {}\n" + "    public class Box<T> {}\n" + "}\n",
            assemblyName: "R14AsmB"
        )

        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolverA = ReferenceResolver.WithReferences([]string{fixtureA.AssemblyPath})
        using let resolverBoth = ReferenceResolver.WithReferences(
            []string{fixtureA.AssemblyPath, fixtureB.AssemblyPath}
        )

        let setA = resolverA.ImageSet!!
        let modA = setA.FindModule("R14AsmA")!!
        let boxDefA = RequireType(modA, "R14Lib.Box`1")
        let ctxA = CompilationImportContext(setA)

        Assert.True(resolverA.TryResolveType("R14Lib.Widget", out var widgetAClr))
        Assert.True(resolverA.TryResolveType("System.Collections.Generic.List`1", out var listOpenAClr))
        let setBoth = resolverBoth.ImageSet!!
        Assert.True(
            resolverBoth.TryResolveMetadataType(
                RequireType(setBoth.FindModule("R14AsmA")!!, "R14Lib.Box`1"),
                out var boxOpenBothClr
            )
        )
        Assert.True(resolverBoth.TryResolveType("System.Collections.Generic.List`1", out var listOpenBothClr))
        Assert.True(
            resolverBoth.TryResolveMetadataType(
                RequireType(setBoth.FindModule("R14AsmA")!!, "R14Lib.Widget"),
                out var widgetABothClr
            )
        )
        Assert.True(
            resolverBoth.TryResolveMetadataType(
                RequireType(setBoth.FindModule("R14AsmB")!!, "R14Lib.Widget"),
                out var widgetBBothClr
            )
        )

        let legacyWidgetA = ImportedTypeSymbol.Get(widgetAClr)
        let legacyListWidgetA = ImportedTypeSymbol.GetConstructed(
            listOpenAClr.MakeGenericType(widgetAClr),
            listOpenAClr,
            ImmutableArray.Create[TypeSymbol](legacyWidgetA)
        )
        let legacyArrWidgetA = ImportedTypeSymbol.Get(widgetAClr.MakeArrayType())

        let metaBoxOfLegacyWidgetA = ctxA.GetConstructed(boxDefA, ImmutableArray.Create[TypeSymbol](legacyWidgetA))
        let metaBoxOfLegacyListA = ctxA.GetConstructed(boxDefA, ImmutableArray.Create[TypeSymbol](legacyListWidgetA))
        let metaBoxOfLegacyArrA = ctxA.GetConstructed(boxDefA, ImmutableArray.Create[TypeSymbol](legacyArrWidgetA))

        // 4907246431: handle-backed Box[legacy A::Widget / List<A::Widget> / A::Widget[]] MUST NOT match
        // reflected Box<B::Widget / List<B::Widget> / B::Widget[]>, while matching A's own reflected types.
        let reflectedBoxWidgetA = boxOpenBothClr.MakeGenericType(widgetABothClr)
        let reflectedBoxWidgetB = boxOpenBothClr.MakeGenericType(widgetBBothClr)
        let reflectedBoxListA = boxOpenBothClr.MakeGenericType(listOpenBothClr.MakeGenericType(widgetABothClr))
        let reflectedBoxListB = boxOpenBothClr.MakeGenericType(listOpenBothClr.MakeGenericType(widgetBBothClr))
        let reflectedBoxArrA = boxOpenBothClr.MakeGenericType(widgetABothClr.MakeArrayType())
        let reflectedBoxArrB = boxOpenBothClr.MakeGenericType(widgetBBothClr.MakeArrayType())

        Assert.True(ConversionMetadataHelpers.SymbolMatchesReflectionType(metaBoxOfLegacyWidgetA, reflectedBoxWidgetA))
        Assert.False(ConversionMetadataHelpers.SymbolMatchesReflectionType(metaBoxOfLegacyWidgetA, reflectedBoxWidgetB))
        Assert.False(
            Conversion.Classify(metaBoxOfLegacyWidgetA, ImportedTypeSymbol.Get(reflectedBoxWidgetB)).IsIdentity
        )

        Assert.True(ConversionMetadataHelpers.SymbolMatchesReflectionType(metaBoxOfLegacyListA, reflectedBoxListA))
        Assert.False(ConversionMetadataHelpers.SymbolMatchesReflectionType(metaBoxOfLegacyListA, reflectedBoxListB))

        Assert.True(ConversionMetadataHelpers.SymbolMatchesReflectionType(metaBoxOfLegacyArrA, reflectedBoxArrA))
        Assert.False(ConversionMetadataHelpers.SymbolMatchesReflectionType(metaBoxOfLegacyArrA, reflectedBoxArrB))

        // 4907246467: source classes deriving from `WithReferences`-only handle-backed `SyncBase` / `AsyncBase`
        // (no IDisposable/IAsyncDisposable interface, pattern-only Dispose/DisposeAsync) bind cleanly.
        let disposeProgram = BindProgram(
            "package ConsumerR14\n" +
                "import System.Threading.Tasks\n" +
                "import R14Lib\n" +
                "public class DerivedSync : SyncBase {}\n" +
                "public class DerivedAsync : AsyncBase {}\n" +
                "public func UseSync() {\n" +
                "    using let s = DerivedSync()\n" +
                "}\n" +
                "public async func UseAsync() Task {\n" +
                "    await using let a = DerivedAsync()\n" +
                "}\n",
            resolverA
        )
        Assert.DoesNotContain(disposeProgram.Diagnostics, (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
    }

    // -------------------------------------------------------------------------
    // 23. Round-15 Copilot review regression (4907413302):
    //     Direct explicit `explicit operator T?(S?)` takes precedence over lifted
    //     `implicit operator T(S)` in explicit `S? -> T?` conversions (matching
    //     `ClrOperatorResolution.TryResolveConversionForTypes`), while implicit `S? -> T?`
    //     still selects the lifted `implicit operator T(S)`.
    // -------------------------------------------------------------------------

    @Fact
    func Round15Regression_DirectExplicitNullableOperator_BeatsLiftedImplicitOperator() {
        using let fixture = CSharpFixture(
            "namespace R15Lib {\n" +
                "    public readonly struct TargetVal {\n" +
                "        public readonly int Code;\n" +
                "        public TargetVal(int code) { Code = code; }\n" +
                "    }\n" +
                "    public readonly struct SourceVal {\n" +
                "        public readonly int Value;\n" +
                "        public SourceVal(int v) { Value = v; }\n" +
                "        public static implicit operator TargetVal(SourceVal s) => new TargetVal(s.Value);\n" +
                "        public static explicit operator TargetVal?(SourceVal? s) => new TargetVal(s?.Value ?? -1);\n" +
                "    }\n" +
                "    public readonly struct DirectReturnSource {\n" +
                "        public readonly int Value;\n" +
                "        public DirectReturnSource(int v) { Value = v; }\n" +
                "        public static implicit operator TargetVal(DirectReturnSource s) => new TargetVal(s.Value);\n" +
                "        public static explicit operator TargetVal?(DirectReturnSource s) => s.Value < 0 ? null : new TargetVal(s.Value);\n" +
                "    }\n" +
                "}\n",
            assemblyName: "R15Asm"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod = set.FindModule("R15Asm")!!
        let sourceVal = RequireType(mod, "R15Lib.SourceVal")
        let directReturnSource = RequireType(mod, "R15Lib.DirectReturnSource")
        let targetVal = RequireType(mod, "R15Lib.TargetVal")
        let nullableSource = NullableTypeSymbol.Get(sourceVal)
        let nullableTarget = NullableTypeSymbol.Get(targetVal)

        // Explicit `S? -> T?` MUST select direct `op_Explicit(SourceVal?) -> TargetVal?` (NOT lifted `op_Implicit`).
        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                nullableSource,
                nullableTarget,
                allowExplicit: true,
                out var explicitRes
            )
        )
        Assert.True(explicitRes.IsExplicit)
        Assert.False(explicitRes.IsLifted)
        Assert.Equal("op_Explicit", explicitRes.Method.Name)

        // Implicit `S? -> T?` MUST still select lifted `op_Implicit(SourceVal) -> TargetVal`.
        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                nullableSource,
                nullableTarget,
                allowExplicit: false,
                out var implicitRes
            )
        )
        Assert.False(implicitRes.IsExplicit)
        Assert.True(implicitRes.IsLifted)
        Assert.Equal("op_Implicit", implicitRes.Method.Name)

        // Explicit `S -> T?` MUST select exact-return `op_Explicit(S) -> T?` ahead of wrapped `op_Implicit(S) -> T`.
        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                directReturnSource,
                nullableTarget,
                allowExplicit: true,
                out var directExplicitRes
            )
        )
        Assert.True(directExplicitRes.IsExplicit)
        Assert.False(directExplicitRes.IsLifted)
        Assert.Equal("op_Explicit", directExplicitRes.Method.Name)

        // Implicit `S -> T?` MUST still select wrapped `op_Implicit(S) -> T`.
        Assert.True(
            ConversionMetadataHelpers.TryResolveMetadataConversionOperator(
                directReturnSource,
                nullableTarget,
                allowExplicit: false,
                out var directImplicitRes
            )
        )
        Assert.False(directImplicitRes.IsExplicit)
        Assert.False(directImplicitRes.IsLifted)
        Assert.Equal("op_Implicit", directImplicitRes.Method.Name)
    }

    // -------------------------------------------------------------------------
    // 24. Round-16 regression: resolver-free UnionTypeOperations.GetUnionCases
    //     substitutes inherited generic member-provider factory owner arguments
    //     (e.g. `IUnionMembers : IFactoryBase<InheritedProviderUnion, int>` -> `int32`, not `TCase`).
    // -------------------------------------------------------------------------

    @Fact
    func Round16Regression_InheritedProviderUnion_ResolverFreeGetUnionCases_SubstitutesFactoryOwner() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "using System.Runtime.CompilerServices;\n" +
                "namespace System.Runtime.CompilerServices {\n" +
                "    [AttributeUsage(AttributeTargets.Class | AttributeTargets.Struct, AllowMultiple = false, Inherited = false)]\n" +
                "    public sealed class UnionAttribute : Attribute { }\n" +
                "    public interface IUnion { object? Value { get; } }\n" +
                "}\n" +
                "namespace R16UnionLib {\n" +
                "    public interface IFactoryBase<TUnion, TCase> : IUnion {\n" +
                "        public static TUnion Create(TCase value) => default!;\n" +
                "    }\n" +
                "    [Union]\n" +
                "    public class InheritedProviderUnion : InheritedProviderUnion.IUnionMembers {\n" +
                "        private readonly object? _value;\n" +
                "        private InheritedProviderUnion(object? value) => _value = value;\n" +
                "        public interface IUnionMembers : IFactoryBase<InheritedProviderUnion, int> {\n" +
                "            public static InheritedProviderUnion Create(string value) => new InheritedProviderUnion(value);\n" +
                "        }\n" +
                "        object? IUnion.Value => _value;\n" +
                "    }\n" +
                "    [Union]\n" +
                "    public class DualInheritedUnion : DualInheritedUnion.IUnionMembers {\n" +
                "        private readonly object? _value;\n" +
                "        private DualInheritedUnion(object? value) => _value = value;\n" +
                "        public interface IUnionMembers : IFactoryBase<DualInheritedUnion, int>, IFactoryBase<DualInheritedUnion, string?> { }\n" +
                "        object? IUnion.Value => _value;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "R16UnionAsm"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod = set.FindModule("R16UnionAsm")!!
        let inheritedUnion = RequireType(mod, "R16UnionLib.InheritedProviderUnion")
        let dualUnion = RequireType(mod, "R16UnionLib.DualInheritedUnion")

        // Resolver-free query (references == nil, info == nil): must substitute `TCase` -> `int32` (not `TypeParameterSymbol`).
        let cases = UnionTypeOperations.GetUnionCases(inheritedUnion, info: nil, references: nil)
        Assert.Equal(2, cases.Length)
        Assert.Contains(cases, (c UnionCaseInfo) -> c.UnderlyingCaseType == TypeSymbol.Int32)
        Assert.Contains(cases, (c UnionCaseInfo) -> c.UnderlyingCaseType == TypeSymbol.String)
        Assert.DoesNotContain(cases, (c UnionCaseInfo) -> c.UnderlyingCaseType is TypeParameterSymbol)

        // Dual inherited specialization of the same generic factory interface: preserves both `int32` and nullable `string?`.
        let dualCases = UnionTypeOperations.GetUnionCases(dualUnion, info: nil, references: nil)
        Assert.Equal(2, dualCases.Length)
        Assert.Contains(dualCases, (c UnionCaseInfo) -> c.UnderlyingCaseType == TypeSymbol.Int32)
        Assert.Contains(dualCases, (c UnionCaseInfo) -> c.UnderlyingCaseType == TypeSymbol.String && c.CanBeNull)
    }

    // -------------------------------------------------------------------------
    // 25. Round-17 regression: MetadataFunctionPointerTypeSymbol exposes its
    //     parameter and return signature positions so direct, nested generic/array,
    //     modified-return (`CallConv*`), and cross-representation function-pointer
    //     contract checks reject mismatched nullability (`delegate*<string?>` vs `delegate*<string>`).
    // -------------------------------------------------------------------------

    @Fact
    func Round17Regression_MetadataFunctionPointer_NullabilityContractsAndCrossRepresentation() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.Default()
        let set = resolver.ImageSet!!
        let listDef = RequireWellKnown(set, "System.Collections.Generic.List`1")
        let callConvCdecl = RequireWellKnown(set, "System.Runtime.CompilerServices.CallConvCdecl")
        let callConvStdcall = RequireWellKnown(set, "System.Runtime.CompilerServices.CallConvStdcall")

        let nullableString = NullableTypeSymbol.Get(TypeSymbol.String)
        let managedHeader = SignatureHeader(
            SignatureKind.Method,
            SignatureCallingConvention.Default,
            SignatureAttributes.None
        )
        let unmanagedExtHeader = SignatureHeader(
            SignatureKind.Method,
            SignatureCallingConvention.Unmanaged,
            SignatureAttributes.None
        )

        // Direct managed handle-backed function pointers: return & parameter nullability mismatches.
        let fpRetNullable = MetadataFunctionPointerTypeSymbol(
            managedHeader,
            requiredParameterCount: 0,
            returnType: nullableString,
            parameterTypes: ImmutableArray[TypeSymbol].Empty,
            ownerImageSet: set
        )
        let fpRetNonNull = MetadataFunctionPointerTypeSymbol(
            managedHeader,
            requiredParameterCount: 0,
            returnType: TypeSymbol.String,
            parameterTypes: ImmutableArray[TypeSymbol].Empty,
            ownerImageSet: set
        )
        let fpParamNonNull = MetadataFunctionPointerTypeSymbol(
            managedHeader,
            requiredParameterCount: 1,
            returnType: TypeSymbol.Void,
            parameterTypes: ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
            ownerImageSet: set
        )
        let fpParamNullable = MetadataFunctionPointerTypeSymbol(
            managedHeader,
            requiredParameterCount: 1,
            returnType: TypeSymbol.Void,
            parameterTypes: ImmutableArray.Create[TypeSymbol](nullableString),
            ownerImageSet: set
        )

        // Unmanaged extended CallConvCdecl pointers where ReturnType is wrapped in MetadataModifiedTypeSymbol.
        let cdeclMods = ImmutableArray.Create(MetadataCustomModifier(callConvCdecl, isRequired: false))
        let stdcallMods = ImmutableArray.Create(MetadataCustomModifier(callConvStdcall, isRequired: false))
        let fpCdeclRetNullable = MetadataFunctionPointerTypeSymbol(
            unmanagedExtHeader,
            requiredParameterCount: 0,
            returnType: MetadataModifiedTypeSymbol(nullableString, cdeclMods, ownerImageSet: set),
            parameterTypes: ImmutableArray[TypeSymbol].Empty,
            ownerImageSet: set
        )
        let fpCdeclRetNonNull = MetadataFunctionPointerTypeSymbol(
            unmanagedExtHeader,
            requiredParameterCount: 0,
            returnType: MetadataModifiedTypeSymbol(TypeSymbol.String, cdeclMods, ownerImageSet: set),
            parameterTypes: ImmutableArray[TypeSymbol].Empty,
            ownerImageSet: set
        )
        let fpStdcallRetNonNull = MetadataFunctionPointerTypeSymbol(
            unmanagedExtHeader,
            requiredParameterCount: 0,
            returnType: MetadataModifiedTypeSymbol(TypeSymbol.String, stdcallMods, ownerImageSet: set),
            parameterTypes: ImmutableArray[TypeSymbol].Empty,
            ownerImageSet: set
        )

        // 1. GetElementPositions exposes parameter and return positions (unwrapping CallConv* modopts).
        let paramPositions = ConversionMetadataHelpers.GetElementPositions(fpParamNullable)
        Assert.Equal(2, paramPositions.Length)
        Assert.Equal(nullableString, paramPositions[0])
        Assert.Equal(TypeSymbol.Void, paramPositions[1])
        let cdeclPositions = ConversionMetadataHelpers.GetElementPositions(fpCdeclRetNullable)
        Assert.Single(cdeclPositions)
        Assert.Equal(nullableString, cdeclPositions[0])

        // 2. Direct identity & contract checks reject return, parameter, and modified-return nullability mismatches.
        Assert.False(Conversion.HaveIdenticalTypeArgumentContracts(fpRetNullable, fpRetNonNull))
        let retConv = Conversion.Classify(fpRetNullable, fpRetNonNull)
        Assert.False(retConv.IsIdentity)
        Assert.False(retConv.IsImplicit)
        Assert.True(retConv.IsExplicit)

        Assert.False(Conversion.HaveIdenticalTypeArgumentContracts(fpParamNonNull, fpParamNullable))
        let paramConv = Conversion.Classify(fpParamNonNull, fpParamNullable)
        Assert.False(paramConv.IsIdentity)
        Assert.False(paramConv.IsImplicit)
        Assert.True(paramConv.IsExplicit)

        Assert.False(Conversion.HaveIdenticalTypeArgumentContracts(fpCdeclRetNullable, fpCdeclRetNonNull))
        let cdeclConv = Conversion.Classify(fpCdeclRetNullable, fpCdeclRetNonNull)
        Assert.False(cdeclConv.IsIdentity)
        Assert.False(cdeclConv.IsImplicit)
        Assert.True(cdeclConv.IsExplicit)

        Assert.False(Conversion.HaveIdenticalTypeArgumentContracts(fpCdeclRetNonNull, fpStdcallRetNonNull))
        Assert.True(Conversion.HaveIdenticalTypeArgumentContracts(fpRetNullable, fpRetNullable))
        Assert.True(Conversion.Classify(fpRetNullable, fpRetNullable).IsIdentity)

        // 3. Nested inside generic containers & arrays: mismatches are completely rejected (Conversion.None).
        let listRetNullable = ConstructedMetadataTypeSymbol(listDef, ImmutableArray.Create[TypeSymbol](fpRetNullable))
        let listRetNonNull = ConstructedMetadataTypeSymbol(listDef, ImmutableArray.Create[TypeSymbol](fpRetNonNull))
        Assert.False(Conversion.Classify(listRetNullable, listRetNonNull).Exists)
        Assert.True(Conversion.Classify(listRetNullable, listRetNullable).IsIdentity)

        let listParamNonNull = ConstructedMetadataTypeSymbol(listDef, ImmutableArray.Create[TypeSymbol](fpParamNonNull))
        let listParamNullable = ConstructedMetadataTypeSymbol(
            listDef,
            ImmutableArray.Create[TypeSymbol](fpParamNullable)
        )
        Assert.False(Conversion.Classify(listParamNonNull, listParamNullable).Exists)

        let listCdeclNullable = ConstructedMetadataTypeSymbol(
            listDef,
            ImmutableArray.Create[TypeSymbol](fpCdeclRetNullable)
        )
        let listCdeclNonNull = ConstructedMetadataTypeSymbol(
            listDef,
            ImmutableArray.Create[TypeSymbol](fpCdeclRetNonNull)
        )
        Assert.False(Conversion.Classify(listCdeclNullable, listCdeclNonNull).Exists)

        let arrRetNullable = MetadataArrayTypeSymbol(fpRetNullable, isVector: true)
        let arrRetNonNull = MetadataArrayTypeSymbol(fpRetNonNull, isVector: true)
        Assert.False(Conversion.Classify(arrRetNullable, arrRetNonNull).Exists)

        // 4. Cross-representation (FunctionPointerTypeSymbol <-> MetadataFunctionPointerTypeSymbol).
        let srcFpRetNullable = FunctionPointerTypeSymbol.GetManaged(ImmutableArray[TypeSymbol].Empty, nullableString)
        let srcFpRetNonNull = FunctionPointerTypeSymbol.GetManaged(ImmutableArray[TypeSymbol].Empty, TypeSymbol.String)
        Assert.False(Conversion.HaveIdenticalTypeArgumentContracts(srcFpRetNullable, fpRetNonNull))
        Assert.False(Conversion.HaveIdenticalTypeArgumentContracts(fpRetNullable, srcFpRetNonNull))
        Assert.True(Conversion.HaveIdenticalTypeArgumentContracts(srcFpRetNonNull, fpRetNonNull))
        Assert.True(Conversion.Classify(srcFpRetNonNull, fpRetNonNull).IsIdentity)
        Assert.False(Conversion.Classify(srcFpRetNullable, fpRetNonNull).IsImplicit)
        Assert.True(Conversion.Classify(srcFpRetNullable, fpRetNonNull).IsExplicit)

        let listSrcNonNull = ConstructedMetadataTypeSymbol(listDef, ImmutableArray.Create[TypeSymbol](srcFpRetNonNull))
        let listSrcNullable = ConstructedMetadataTypeSymbol(
            listDef,
            ImmutableArray.Create[TypeSymbol](srcFpRetNullable)
        )
        Assert.True(Conversion.Classify(listSrcNonNull, listRetNonNull).IsIdentity)
        Assert.False(Conversion.Classify(listSrcNullable, listRetNonNull).Exists)
    }

    @Fact
    func FunctionPointerRefKinds_AreComparedAcrossRepresentations() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.Default()
        let set = resolver.ImageSet!!
        let inAttribute = RequireWellKnown(set, "System.Runtime.InteropServices.InAttribute")
        let outAttribute = RequireWellKnown(set, "System.Runtime.InteropServices.OutAttribute")
        let unknownAttribute = RequireWellKnown(set, "System.Runtime.CompilerServices.IsReadOnlyAttribute")
        let byRef = ByRefTypeSymbol.Get(TypeSymbol.Int32)
        let inRef = MetadataModifiedTypeSymbol(
            byRef,
            ImmutableArray.Create(MetadataCustomModifier(inAttribute, isRequired: true)),
            ownerImageSet: set
        )
        let outRef = MetadataModifiedTypeSymbol(
            byRef,
            ImmutableArray.Create(MetadataCustomModifier(outAttribute, isRequired: true)),
            ownerImageSet: set
        )
        let unknownRef = MetadataModifiedTypeSymbol(
            byRef,
            ImmutableArray.Create(MetadataCustomModifier(unknownAttribute, isRequired: true)),
            ownerImageSet: set
        )
        let header = SignatureHeader(SignatureKind.Method, SignatureCallingConvention.Default, SignatureAttributes.None)
        let makeMetadata(TypeSymbol, TypeSymbol) -> MetadataFunctionPointerTypeSymbol = (
            parameter TypeSymbol,
            result TypeSymbol
        ) -> MetadataFunctionPointerTypeSymbol(
            header,
            requiredParameterCount: 1,
            returnType: result,
            parameterTypes: ImmutableArray.Create[TypeSymbol](parameter),
            ownerImageSet: set
        )
        let metadataRef = makeMetadata(byRef, byRef)
        let metadataIn = makeMetadata(inRef, inRef)
        let metadataOut = makeMetadata(outRef, byRef)
        let metadataUnknown = makeMetadata(unknownRef, byRef)
        let plain = FunctionPointerTypeSymbol.GetManaged(ImmutableArray.Create[TypeSymbol](byRef), byRef)
        let input = plain.WithRefKinds(ImmutableArray.Create(RefKind.In), RefKind.RefReadOnly)
        let output = plain.WithRefKinds(ImmutableArray.Create(RefKind.Out), RefKind.Ref)

        Assert.Same(input, plain.WithRefKinds(ImmutableArray.Create(RefKind.In), RefKind.RefReadOnly))
        Assert.True(Conversion.HaveIdenticalTypeArgumentContracts(plain, metadataRef))
        Assert.True(Conversion.HaveIdenticalTypeArgumentContracts(input, metadataIn))
        Assert.True(Conversion.HaveIdenticalTypeArgumentContracts(output, metadataOut))
        Assert.False(Conversion.HaveIdenticalTypeArgumentContracts(plain, input))
        Assert.False(Conversion.HaveIdenticalTypeArgumentContracts(metadataRef, metadataIn))
        Assert.False(Conversion.HaveIdenticalTypeArgumentContracts(metadataIn, metadataOut))
        Assert.False(Conversion.HaveIdenticalTypeArgumentContracts(metadataUnknown, metadataRef))
        Assert.False(Conversion.Classify(input, metadataRef).IsImplicit)
        Assert.False(Conversion.Classify(metadataRef, input).IsImplicit)

        let changedRef = ByRefTypeSymbol.Get(TypeSymbol.Int64)
        let substituted = input.Substitute(
            (type TypeSymbol) -> if object.ReferenceEquals(type, byRef) {
                changedRef
            } else {
                type
            }
        )
        Assert.Equal(RefKind.In, substituted.GetParameterRefKind(0))
        Assert.Equal(RefKind.RefReadOnly, substituted.ReturnRefKind)
        Assert.Same(changedRef, substituted.ParameterTypes[0])
        Assert.Same(changedRef, substituted.ReturnType)

        let annotated = ByRefTypeSymbol.Get(
            NullabilityAnnotatedTypeSymbol(TypeSymbol.String, ImmutableArray.Create[uint8](uint8(1)))
        )
        let positions = ImmutableArray.Create[TypeSymbol](annotated)
        let managed = FunctionPointerTypeSymbol.GetManaged(positions, TypeSymbol.Void)
        let unmanaged = FunctionPointerTypeSymbol.Get(
            System.Runtime.InteropServices.CallingConvention.Cdecl,
            positions,
            TypeSymbol.Void
        )
        let managedIn = managed.WithRefKinds(ImmutableArray.Create(RefKind.In), RefKind.None)
        let unmanagedIn = unmanaged.WithRefKinds(ImmutableArray.Create(RefKind.In), RefKind.None)
        Assert.NotSame(managedIn, unmanagedIn)
        Assert.True(managedIn.IsManaged)
        Assert.False(unmanagedIn.IsManaged)

        let cdecl = RequireWellKnown(set, "System.Runtime.CompilerServices.CallConvCdecl")
        let suppress = RequireWellKnown(set, "System.Runtime.CompilerServices.CallConvSuppressGCTransition")
        let conventions = ImmutableArray.Create(
            MetadataCustomModifier(cdecl, isRequired: false),
            MetadataCustomModifier(suppress, isRequired: false)
        )
        let unmanagedHeader = SignatureHeader(
            SignatureKind.Method,
            SignatureCallingConvention.Unmanaged,
            SignatureAttributes.None
        )
        let metaUnmanaged = MetadataFunctionPointerTypeSymbol(
            unmanagedHeader,
            requiredParameterCount: 1,
            returnType: MetadataModifiedTypeSymbol(TypeSymbol.Void, conventions, ownerImageSet: set),
            parameterTypes: ImmutableArray.Create[TypeSymbol](inRef),
            ownerImageSet: set
        )
        let reordered = FunctionPointerTypeSymbol.GetUnmanagedExtended(
            ImmutableArray.Create("SuppressGCTransition", "Cdecl"),
            ImmutableArray[Type].Empty,
            ImmutableArray.Create[TypeSymbol](byRef),
            TypeSymbol.Void
        )
        Assert.True(
            Conversion
                .Classify(reordered.WithRefKinds(ImmutableArray.Create(RefKind.In), RefKind.None), metaUnmanaged)
                .IsImplicit
        )
        Assert.False(
            Conversion
                .Classify(reordered.WithRefKinds(ImmutableArray.Create(RefKind.Out), RefKind.None), metaUnmanaged)
                .IsImplicit
        )
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    shared {
        private let ForbiddenPattern Regex = Regex("\\.ClrType\\b", RegexOptions.Compiled)

        private func BindProgram(source string, resolver ReferenceResolver) BoundProgram {
            let tree = SyntaxTree.Parse(SourceText.From(source, "Test5144.gs"))
            let syntaxErrors = tree
                .Diagnostics
                .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                .ToArray()
            Assert.True(
                syntaxErrors.Length == 0,
                "Failed to parse fixture: ${string.Join("; ", syntaxErrors.Select((d Diagnostic) -> d.ToString()))}"
            )
            let compilation = Compilation(resolver, tree){IsLibrary = true}
            let program = compilation.GetBoundProgram(default(CancellationToken))
            let errors = program.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error).ToArray()
            Assert.True(
                errors.Length == 0,
                "Failed to bind fixture: ${string.Join("; ", errors.Select((d Diagnostic) -> d.ToString()))}"
            )
            return program
        }

        private func EmitLibraryBytes(source string, assemblyName string) []uint8 {
            using let resolver = ReferenceResolver.Default()
            let program = BindProgram(source, resolver)
            using let ms = MemoryStream()
            ReflectionMetadataEmitter.Emit(program, ms, references: resolver, assemblyName: assemblyName)
            return ms.ToArray()
        }

        private func BuildImageSetWithLibraries(libraryBytes [][]uint8) ReferenceImageSet {
            using let mode = MetadataModel.Override(MetadataModelMode.Handles)
            using let defaultResolver = SampleReferences.CreateResolver()
            let hostSet = defaultResolver.ImageSet!!
            let images = ImmutableArray.CreateBuilder[ReferenceImage](libraryBytes.Length + hostSet.Modules.Length)
            for var i = 0; i < libraryBytes.Length; i++ {
                images.Add(ReferenceImage(libraryBytes[i], "synthetic-$i.dll", isSearched: true))
            }
            for module in hostSet.Modules {
                images.Add(ReferenceImage(module.Image, module.Path, module.IsSearched))
            }
            return ReferenceImageSet(images.ToImmutable())
        }

        private func RequireType(module MetadataModule, fullName string) MetadataTypeSymbol {
            for handle in module.Reader.TypeDefinitions {
                if string.Equals(module.GetFullName(handle), fullName, StringComparison.Ordinal) {
                    return module.GetTypeSymbol(handle)
                }
            }
            throw InvalidOperationException("Type '$fullName' not found in module '${module.Identity.Name}'.")
        }

        private func RequireWellKnown(set ReferenceImageSet, fullName string) MetadataTypeSymbol {
            let resolved = set.WellKnown.TryGet(fullName) ?? set.TryResolveName(fullName)
            Assert.NotNull(resolved)
            let sym = set.GetTypeSymbol(resolved!!)
            Assert.NotNull(sym)
            return sym!!
        }

        private func ScanFile(file string, offenders List[string]) {
            let relative = TestSource.RelativeStem(file)
            let lines = File.ReadAllLines(file)
            for var i = 0; i < lines.Length; i++ {
                let code = StripCommentsAndStrings(lines[i])
                if ForbiddenPattern.IsMatch(code) {
                    offenders.Add("$relative:${i + 1}: ${lines[i].Trim()}")
                }
            }
        }

        private func StripCommentsAndStrings(line string) string {
            let sb = StringBuilder(line.Length)
            var i = 0
            while i < line.Length {
                if i + 1 < line.Length && line[i] == '/' && line[i + 1] == '/' {
                    break
                }
                if line[i] == '"' {
                    i++
                    while i < line.Length {
                        if line[i] == '\\' && i + 1 < line.Length {
                            i += 2
                            continue
                        }
                        if line[i] == '"' {
                            i++
                            break
                        }
                        i++
                    }
                    continue
                }
                if line[i] == '\'' {
                    i++
                    while i < line.Length {
                        if line[i] == '\\' && i + 1 < line.Length {
                            i += 2
                            continue
                        }
                        if line[i] == '\'' {
                            i++
                            break
                        }
                        i++
                    }
                    continue
                }
                sb.Append(line[i])
                i++
            }
            return sb.ToString()
        }

        private func BuildModReqInReturnDelegateAssembly(assemblyName string) []uint8 {
            let mb = MetadataBuilder()
            let _ = mb.AddModule(
                0,
                mb.GetOrAddString("$assemblyName.dll"),
                mb.GetOrAddGuid(Guid.NewGuid()),
                default(GuidHandle),
                default(GuidHandle)
            )
            let _ = mb.AddAssembly(
                mb.GetOrAddString(assemblyName),
                Version(1, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                cast[AssemblyFlags](0),
                AssemblyHashAlgorithm.None
            )
            let coreAsm = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Runtime"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                mb.GetOrAddBlob([]uint8{0xb0, 0x3f, 0x5f, 0x7f, 0x11, 0xd5, 0x0a, 0x3a}),
                cast[AssemblyFlags](0),
                default(BlobHandle)
            )
            let multicastRef = mb.AddTypeReference(
                coreAsm,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("MulticastDelegate")
            )
            let inAttrRef = mb.AddTypeReference(
                coreAsm,
                mb.GetOrAddString("System.Runtime.InteropServices"),
                mb.GetOrAddString("InAttribute")
            )

            // <Module> type
            let _ = mb.AddTypeDefinition(
                cast[TypeAttributes](0),
                default(StringHandle),
                mb.GetOrAddString("<Module>"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )

            // Signature: instance method () -> modreq(System.Runtime.InteropServices.InAttribute) int32&
            // (NO IsReadOnlyAttribute on any Parameter row!)
            let invokeSig = BlobBuilder()
            invokeSig.WriteByte(0x20) // HASTHIS
            invokeSig.WriteByte(0x00) // 0 parameters
            invokeSig.WriteByte(0x1F) // ELEMENT_TYPE_CMOD_REQD
            invokeSig.WriteCompressedInteger(CodedIndex.TypeDefOrRefOrSpec(inAttrRef))
            invokeSig.WriteByte(0x10) // ELEMENT_TYPE_BYREF
            invokeSig.WriteByte(0x08) // ELEMENT_TYPE_I4

            let invokeHandle = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.NewSlot | MethodAttributes.Virtual,
                MethodImplAttributes.Runtime,
                mb.GetOrAddString("Invoke"),
                mb.GetOrAddBlob(invokeSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Sealed | TypeAttributes.AutoClass | TypeAttributes.AnsiClass,
                mb.GetOrAddString(assemblyName),
                mb.GetOrAddString("ModReqOnlyRefRoDel"),
                multicastRef,
                MetadataTokens.FieldDefinitionHandle(1),
                invokeHandle
            )

            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(mb),
                BlobBuilder()
            )
            let peBlob = BlobBuilder()
            let _ = peBuilder.Serialize(peBlob)
            return peBlob.ToArray()
        }

        private func DecodeMethodOpcodes(peReader PEReader, reader MetadataReader, methodName string) List[ILOpCode] {
            var targetHandle = default(MethodDefinitionHandle)
            for mdHandle in reader.MethodDefinitions {
                let md = reader.GetMethodDefinition(mdHandle)
                if reader.GetString(md.Name) == methodName {
                    targetHandle = mdHandle
                    break
                }
            }
            Assert.False(targetHandle.IsNil, "Emitted method '$methodName' not found in PE.")
            let methodDef = reader.GetMethodDefinition(targetHandle)
            let body = peReader.GetMethodBody(methodDef.RelativeVirtualAddress)
            let il = body.GetILBytes()!!
            let opcodes = List[ILOpCode]()
            var offset = 0
            while offset < il.Length {
                let rawByte = il[offset]
                offset++
                var op ILOpCode
                if rawByte == 0xFE {
                    Assert.True(offset < il.Length)
                    let second = il[offset]
                    offset++
                    op = cast[ILOpCode](0xFE00 | cast[int32](second))
                } else {
                    op = cast[ILOpCode](cast[int32](rawByte))
                }
                opcodes.Add(op)
                offset += GetIlOperandByteLength(op, il, offset)
            }
            return opcodes
        }

        private func GetIlOperandByteLength(op ILOpCode, il []uint8, offset int32) int32 {
            if op == ILOpCode.Switch {
                let count = BitConverter.ToInt32(il, offset)
                return 4 + count * 4
            }
            return switch op {
                case ILOpCode.Br_s,
                ILOpCode.Brfalse_s,
                ILOpCode.Brtrue_s,
                ILOpCode.Beq_s,
                ILOpCode.Bge_s,
                ILOpCode.Bgt_s,
                ILOpCode.Ble_s,
                ILOpCode.Blt_s,
                ILOpCode.Bne_un_s,
                ILOpCode.Bge_un_s,
                ILOpCode.Bgt_un_s,
                ILOpCode.Ble_un_s,
                ILOpCode.Blt_un_s,
                ILOpCode.Leave_s,
                ILOpCode.Ldc_i4_s,
                ILOpCode.Ldarg_s,
                ILOpCode.Ldarga_s,
                ILOpCode.Starg_s,
                ILOpCode.Ldloc_s,
                ILOpCode.Ldloca_s,
                ILOpCode.Stloc_s,
                ILOpCode.Unaligned: 1
                case ILOpCode.Ldarg, ILOpCode.Ldarga, ILOpCode.Starg, ILOpCode.Ldloc, ILOpCode.Ldloca, ILOpCode.Stloc: 2
                case ILOpCode.Br,
                ILOpCode.Brfalse,
                ILOpCode.Brtrue,
                ILOpCode.Beq,
                ILOpCode.Bge,
                ILOpCode.Bgt,
                ILOpCode.Ble,
                ILOpCode.Blt,
                ILOpCode.Bne_un,
                ILOpCode.Bge_un,
                ILOpCode.Bgt_un,
                ILOpCode.Ble_un,
                ILOpCode.Blt_un,
                ILOpCode.Leave,
                ILOpCode.Ldc_i4,
                ILOpCode.Ldc_r4,
                ILOpCode.Call,
                ILOpCode.Calli,
                ILOpCode.Callvirt,
                ILOpCode.Jmp,
                ILOpCode.Newobj,
                ILOpCode.Castclass,
                ILOpCode.Isinst,
                ILOpCode.Unbox,
                ILOpCode.Unbox_any,
                ILOpCode.Box,
                ILOpCode.Newarr,
                ILOpCode.Ldfld,
                ILOpCode.Ldflda,
                ILOpCode.Stfld,
                ILOpCode.Ldsfld,
                ILOpCode.Ldsflda,
                ILOpCode.Stsfld,
                ILOpCode.Ldobj,
                ILOpCode.Stobj,
                ILOpCode.Cpobj,
                ILOpCode.Initobj,
                ILOpCode.Constrained,
                ILOpCode.Sizeof,
                ILOpCode.Ldtoken,
                ILOpCode.Ldstr,
                ILOpCode.Ldelem,
                ILOpCode.Ldelema,
                ILOpCode.Stelem,
                ILOpCode.Mkrefany,
                ILOpCode.Refanyval,
                ILOpCode.Ldftn,
                ILOpCode.Ldvirtftn: 4
                case ILOpCode.Ldc_i8, ILOpCode.Ldc_r8: 8
                default: 0
            }
        }
    }
}

public class R4HomonymWidget { }
