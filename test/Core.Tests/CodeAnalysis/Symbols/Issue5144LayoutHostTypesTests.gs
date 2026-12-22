// <copyright file="Issue5144LayoutHostTypesTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection.Metadata
import System.Runtime.CompilerServices
import System.Runtime.InteropServices
import System.Threading.Channels
import Xunit

/// ADR-0209 PR 2d (#5144): `LayoutHostTypes` bridge parity (section 8, row Q30).
/// Verifies built-in primitives, source and imported enums, nested source structs, host-present
/// imported value types (`Guid`, `DateTime`, `TimeSpan`), and non-host imported value types.
open class Issue5144LayoutHostTypesTests {
    @Fact
    func BuiltInPrimitives_ResolveToHostTypesAndExactSizes_WithoutReadingClrType() {
        let pairs = [](TypeSymbol, Type, int32){
            (TypeSymbol.Bool, typeof(bool), 1),
            (TypeSymbol.Char, typeof(char), 2),
            (TypeSymbol.Int8, typeof(int8), 1),
            (TypeSymbol.UInt8, typeof(uint8), 1),
            (TypeSymbol.Int16, typeof(int16), 2),
            (TypeSymbol.UInt16, typeof(uint16), 2),
            (TypeSymbol.Int32, typeof(int32), 4),
            (TypeSymbol.UInt32, typeof(uint32), 4),
            (TypeSymbol.Int64, typeof(int64), 8),
            (TypeSymbol.UInt64, typeof(uint64), 8),
            (TypeSymbol.NInt, typeof(nint), nint.Size),
            (TypeSymbol.NUInt, typeof(nuint), nint.Size),
            (TypeSymbol.Float32, typeof(float32), 4),
            (TypeSymbol.Float64, typeof(float64), 8),
            (TypeSymbol.Decimal, typeof(decimal), 16)
        }
        Assert.NotEmpty(pairs)
        for (symbol, expectedHost, expectedSize) in pairs {
            Assert.True(LayoutHostTypes.TryGetBuiltInHostType(symbol, out var builtIn))
            Assert.Equal(expectedHost, builtIn)
            Assert.Equal(expectedHost, LayoutHostTypes.ResolveFieldHostType(symbol))
            Assert.True(LayoutHostTypes.TryGetBuiltInStorageSize(symbol, out var builtInSize))
            Assert.Equal(expectedSize, builtInSize)
            Assert.True(StructLayoutBinder.TryGetStorageSize(symbol, out var binderSize))
            Assert.Equal(expectedSize, binderSize)
        }
        Assert.Equal(typeof(string), LayoutHostTypes.ResolveFieldHostType(TypeSymbol.String))
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(TypeSymbol.Object))
        Assert.Equal(
            typeof(Nullable[int32]),
            LayoutHostTypes.ResolveFieldHostType(NullableTypeSymbol.Get(TypeSymbol.Int32))
        )
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(NullableTypeSymbol.Get(TypeSymbol.String)))
        Assert.Equal(typeof(string), LayoutHostTypes.ResolveFieldHostType(PlatformTypeSymbol.Get(TypeSymbol.String)))
    }

    @Fact
    func SourceEnumsAndNestedSourceStructs_ComputeExactLayoutSizes() {
        const source = `
package P
import System.Runtime.InteropServices

enum Kind {
    Zero,
    One
}

@StructLayout(LayoutKind.Sequential, Pack: 1)
struct Inner {
    var Flag uint8
    var Tag Kind
}

@StructLayout(LayoutKind.Sequential, Pack: 1)
struct Outer {
    var Nested Inner
    var Wide int64
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source))
        let scope_ = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
        Assert.Empty(scope_.Diagnostics)
        let kind = scope_.Enums.Single((e EnumSymbol) -> e.Name == "Kind")
        let inner = scope_.Structs.Single((s StructSymbol) -> s.Name == "Inner")
        let outer = scope_.Structs.Single((s StructSymbol) -> s.Name == "Outer")

        Assert.Equal(typeof(int32), LayoutHostTypes.ResolveFieldHostType(kind))
        Assert.True(StructLayoutBinder.TryGetStorageSize(kind, out var kindSize))
        Assert.Equal(4, kindSize)

        Assert.True(StructValue.TryGetStorageSize(inner, out var innerSize))
        Assert.Equal(5, innerSize)
        Assert.True(StructValue.TryGetStorageSize(outer, out var outerSize))
        Assert.Equal(13, outerSize)
        Assert.True(StructLayoutBinder.TryGetStorageSize(outer, out var binderOuterSize))
        Assert.Equal(13, binderOuterSize)
    }

    @Fact
    func ImportedValueTypes_ResolveHostTypesWhenPresent_AndFallbackToObjectWhenNotInHost() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "using System.Runtime.InteropServices;",
                    "namespace N5144Layout {",
                    "    public enum ImportedByteEnum : byte { A = 1, B = 2 }",
                    "    public enum ImportedLongEnum : long { Big = 10 }",
                    "    [StructLayout(LayoutKind.Sequential, Size = 24)]",
                    "    public struct NonHostStruct { public long A; public long B; public long C; }",
                    "    public class ReferenceHolder { public int X; }",
                    "}"
                }
            ),
            assemblyName: "LayoutHost5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let customModule = set.FindModule("LayoutHost5144")!!

        let guidSymbol = TypeOf(coreLib, "System.Guid")
        let dateTimeSymbol = TypeOf(coreLib, "System.DateTime")
        let timeSpanSymbol = TypeOf(coreLib, "System.TimeSpan")
        let dayOfWeekSymbol = TypeOf(coreLib, "System.DayOfWeek")
        let byteEnumSymbol = TypeOf(customModule, "N5144Layout.ImportedByteEnum")
        let longEnumSymbol = TypeOf(customModule, "N5144Layout.ImportedLongEnum")
        let nonHostSymbol = TypeOf(customModule, "N5144Layout.NonHostStruct")
        let refHolderSymbol = TypeOf(customModule, "N5144Layout.ReferenceHolder")

        // Handle-backed symbols have ClrType == nil, yet LayoutHostTypes resolves host types directly.
        Assert.Null(guidSymbol.ClrType)
        Assert.Null(dateTimeSymbol.ClrType)
        Assert.Null(timeSpanSymbol.ClrType)
        Assert.Null(nonHostSymbol.ClrType)

        Assert.Equal(typeof(Guid), LayoutHostTypes.ResolveFieldHostType(guidSymbol))
        Assert.Equal(typeof(DateTime), LayoutHostTypes.ResolveFieldHostType(dateTimeSymbol))
        Assert.Equal(typeof(TimeSpan), LayoutHostTypes.ResolveFieldHostType(timeSpanSymbol))
        Assert.Equal(typeof(Nullable[Guid]), LayoutHostTypes.ResolveFieldHostType(NullableTypeSymbol.Get(guidSymbol)))

        // Imported enums map to their underlying primitive host type.
        Assert.Equal(typeof(int32), LayoutHostTypes.ResolveFieldHostType(dayOfWeekSymbol))
        Assert.Equal(typeof(uint8), LayoutHostTypes.ResolveFieldHostType(byteEnumSymbol))
        Assert.Equal(typeof(int64), LayoutHostTypes.ResolveFieldHostType(longEnumSymbol))

        // Non-host imported value types and imported reference types fall back to typeof(object) (ADR-0209 section 8).
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(nonHostSymbol))
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(refHolderSymbol))

        // ADR-0209 sections 8 and 15: direct Marshal.SizeOf on imported value types keeps returning false.
        Assert.False(StructLayoutBinder.TryGetStorageSize(guidSymbol, out _))
        Assert.False(StructLayoutBinder.TryGetStorageSize(dateTimeSymbol, out _))
        Assert.False(StructLayoutBinder.TryGetStorageSize(timeSpanSymbol, out _))
        Assert.False(StructLayoutBinder.TryGetStorageSize(nonHostSymbol, out _))

        // MLC-backed ImportedTypeSymbols match the exact same LayoutHostTypes answers.
        let mlcGuid = ImportedTypeSymbol.GetWithoutNullability(
            resolver.FindTypeForComparison("System.Private.CoreLib", "System.Guid")!!,
            NullabilityFreeReason.TypeStructure
        )
        let mlcDateTime = ImportedTypeSymbol.GetWithoutNullability(
            resolver.FindTypeForComparison("System.Private.CoreLib", "System.DateTime")!!,
            NullabilityFreeReason.TypeStructure
        )
        let mlcTimeSpan = ImportedTypeSymbol.GetWithoutNullability(
            resolver.FindTypeForComparison("System.Private.CoreLib", "System.TimeSpan")!!,
            NullabilityFreeReason.TypeStructure
        )
        let mlcNonHost = ImportedTypeSymbol.GetWithoutNullability(
            resolver.FindTypeForComparison("LayoutHost5144", "N5144Layout.NonHostStruct")!!,
            NullabilityFreeReason.TypeStructure
        )
        Assert.Equal(typeof(Guid), LayoutHostTypes.ResolveFieldHostType(mlcGuid))
        Assert.Equal(typeof(DateTime), LayoutHostTypes.ResolveFieldHostType(mlcDateTime))
        Assert.Equal(typeof(TimeSpan), LayoutHostTypes.ResolveFieldHostType(mlcTimeSpan))
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(mlcNonHost))
        Assert.False(StructLayoutBinder.TryGetStorageSize(mlcGuid, out _))
        Assert.False(StructLayoutBinder.TryGetStorageSize(mlcNonHost, out _))

        // StructValue.TryGetStorageSize on source structs containing handle-backed imported fields.
        let hostFieldsStruct = MakePackedStruct(
            "HostFields",
            ImmutableArray.Create(
                FieldSymbol("Id", guidSymbol, Accessibility.Public),
                FieldSymbol("Stamp", dateTimeSymbol, Accessibility.Public),
                FieldSymbol("Elapsed", timeSpanSymbol, Accessibility.Public),
                FieldSymbol("Tag", byteEnumSymbol, Accessibility.Public)
            )
        )
        Assert.True(StructValue.TryGetStorageSize(hostFieldsStruct, out var hostFieldsSize))
        Assert.Equal(Unsafe.SizeOf[Guid]() + Unsafe.SizeOf[DateTime]() + Unsafe.SizeOf[TimeSpan]() + 1, hostFieldsSize)

        let nonHostFieldsStruct = MakePackedStruct(
            "NonHostFields",
            ImmutableArray.Create(FieldSymbol("Foreign", nonHostSymbol, Accessibility.Public))
        )
        Assert.True(StructValue.TryGetStorageSize(nonHostFieldsStruct, out var nonHostFieldsSize))
        Assert.Equal(nint.Size, nonHostFieldsSize)
    }

    @Fact
    func TupleAndFunctionPointerFields_PreserveValueTupleAndPointerStorageRepresentations() {
        let pairTuple = TupleTypeSymbol.Get(ImmutableArray.Create(TypeSymbol.Int64, TypeSymbol.Int64))
        let nullablePairTuple = NullableTypeSymbol.Get(pairTuple)
        let eightTuple = TupleTypeSymbol.Get(
            ImmutableArray.Create(
                TypeSymbol.Int64,
                TypeSymbol.Int64,
                TypeSymbol.Int64,
                TypeSymbol.Int64,
                TypeSymbol.Int64,
                TypeSymbol.Int64,
                TypeSymbol.Int64,
                TypeSymbol.Int64
            )
        )
        let managedFnPtr = FunctionPointerTypeSymbol.GetManaged(
            ImmutableArray.Create(TypeSymbol.Int32),
            TypeSymbol.Void
        )
        let unmanagedFnPtr = FunctionPointerTypeSymbol.Get(
            CallingConvention.Cdecl,
            ImmutableArray.Create(TypeSymbol.Int32),
            TypeSymbol.Int32
        )

        Assert.Equal(typeof(ValueTuple[int64, int64]), LayoutHostTypes.ResolveFieldHostType(pairTuple))
        Assert.Equal(
            typeof(Nullable[ValueTuple[int64, int64]]),
            LayoutHostTypes.ResolveFieldHostType(nullablePairTuple)
        )
        Assert.Equal(
            typeof(ValueTuple[int64, int64, int64, int64, int64, int64, int64, ValueTuple[int64]]),
            LayoutHostTypes.ResolveFieldHostType(eightTuple)
        )
        Assert.Equal(typeof(nint), LayoutHostTypes.ResolveFieldHostType(managedFnPtr))
        Assert.Equal(typeof(nint), LayoutHostTypes.ResolveFieldHostType(unmanagedFnPtr))
        Assert.True(StructLayoutBinder.TryGetStorageSize(managedFnPtr, out var fnPtrSize))
        Assert.Equal(nint.Size, fnPtrSize)

        let pairStruct = MakePackedStruct(
            "PairHolder",
            ImmutableArray.Create(FieldSymbol("Pair", pairTuple, Accessibility.Public))
        )
        Assert.True(StructValue.TryGetStorageSize(pairStruct, out var pairSize))
        Assert.Equal(16, pairSize)

        let nullablePairStruct = MakePackedStruct(
            "NullablePairHolder",
            ImmutableArray.Create(FieldSymbol("MaybePair", nullablePairTuple, Accessibility.Public))
        )
        Assert.True(StructValue.TryGetStorageSize(nullablePairStruct, out var nullablePairSize))
        Assert.Equal(Unsafe.SizeOf[Nullable[ValueTuple[int64, int64]]](), nullablePairSize)

        let eightStruct = MakePackedStruct(
            "EightHolder",
            ImmutableArray.Create(FieldSymbol("Eight", eightTuple, Accessibility.Public))
        )
        Assert.True(StructValue.TryGetStorageSize(eightStruct, out var eightSize))
        Assert.Equal(64, eightSize)

        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let metaFnPtr = set.GetFunctionPointer(
            SignatureHeader(SignatureKind.Method, SignatureCallingConvention.Default, SignatureAttributes.None),
            1,
            TypeSymbol.Void,
            ImmutableArray.Create(TypeSymbol.Int32)
        )
        Assert.Equal(typeof(nint), LayoutHostTypes.ResolveFieldHostType(metaFnPtr))
        Assert.True(StructLayoutBinder.TryGetStorageSize(metaFnPtr, out var metaFnPtrSize))
        Assert.Equal(nint.Size, metaFnPtrSize)
    }

    @Fact
    func ConstructedImportedValueTypes_ResolveGenericArgumentsByExactHostIdentity() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "using System.Collections.Generic;",
                    "namespace N5144GenericLayout {",
                    "    public enum NonHostEnum : byte { A = 1 }",
                    "    public struct NonHostStruct { public long X; public long Y; }",
                    "    public class NonHostClass { public int Z; }",
                    "    public class Carrier {",
                    "        public KeyValuePair<NonHostStruct, long> WithNonHostStruct;",
                    "        public KeyValuePair<NonHostEnum, long> WithNonHostEnum;",
                    "        public KeyValuePair<NonHostClass, long> WithNonHostClass;",
                    "        public KeyValuePair<DayOfWeek, long> WithHostEnum;",
                    "        public KeyValuePair<Uri, long> WithHostRef;",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "GenericLayout5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let custom = set.FindModule("GenericLayout5144")!!

        let kvpDef = TypeOf(coreLib, "System.Collections.Generic.KeyValuePair`2")
        let dayOfWeek = TypeOf(coreLib, "System.DayOfWeek")
        let uriModule = set.FindModule("System.Private.Uri")!!
        let uri = TypeOf(uriModule, "System.Uri")
        let nonHostStruct = TypeOf(custom, "N5144GenericLayout.NonHostStruct")
        let nonHostEnum = TypeOf(custom, "N5144GenericLayout.NonHostEnum")
        let nonHostClass = TypeOf(custom, "N5144GenericLayout.NonHostClass")

        let handleWithNonHostStruct = set.GetConstructed(
            kvpDef,
            ImmutableArray.Create[TypeSymbol](nonHostStruct, TypeSymbol.Int64)
        )
        let handleWithNonHostEnum = set.GetConstructed(
            kvpDef,
            ImmutableArray.Create[TypeSymbol](nonHostEnum, TypeSymbol.Int64)
        )
        let handleWithNonHostClass = set.GetConstructed(
            kvpDef,
            ImmutableArray.Create[TypeSymbol](nonHostClass, TypeSymbol.Int64)
        )
        let handleWithHostEnum = set.GetConstructed(
            kvpDef,
            ImmutableArray.Create[TypeSymbol](dayOfWeek, TypeSymbol.Int64)
        )
        let handleWithHostRef = set.GetConstructed(kvpDef, ImmutableArray.Create[TypeSymbol](uri, TypeSymbol.Int64))

        let carrierType = resolver.FindTypeForComparison("GenericLayout5144", "N5144GenericLayout.Carrier")!!
        let mlcWithNonHostStruct = ImportedTypeSymbol.GetWithoutNullability(
            carrierType.GetField("WithNonHostStruct")!!.FieldType,
            NullabilityFreeReason.TypeStructure
        )
        let mlcWithNonHostEnum = ImportedTypeSymbol.GetWithoutNullability(
            carrierType.GetField("WithNonHostEnum")!!.FieldType,
            NullabilityFreeReason.TypeStructure
        )
        let mlcWithNonHostClass = ImportedTypeSymbol.GetWithoutNullability(
            carrierType.GetField("WithNonHostClass")!!.FieldType,
            NullabilityFreeReason.TypeStructure
        )
        let mlcWithHostEnum = ImportedTypeSymbol.GetWithoutNullability(
            carrierType.GetField("WithHostEnum")!!.FieldType,
            NullabilityFreeReason.TypeStructure
        )
        let mlcWithHostRef = ImportedTypeSymbol.GetWithoutNullability(
            carrierType.GetField("WithHostRef")!!.FieldType,
            NullabilityFreeReason.TypeStructure
        )

        // Any unavailable generic argument falls back for the whole construction, matching MLC.
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(handleWithNonHostStruct))
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(mlcWithNonHostStruct))
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(handleWithNonHostEnum))
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(mlcWithNonHostEnum))
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(handleWithNonHostClass))
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(mlcWithNonHostClass))

        // Available host enum and reference type arguments keep exact host identity (not underlying primitive / object).
        Assert.Equal(typeof(KeyValuePair[DayOfWeek, int64]), LayoutHostTypes.ResolveFieldHostType(handleWithHostEnum))
        Assert.Equal(typeof(KeyValuePair[DayOfWeek, int64]), LayoutHostTypes.ResolveFieldHostType(mlcWithHostEnum))
        Assert.Equal(typeof(KeyValuePair[Uri, int64]), LayoutHostTypes.ResolveFieldHostType(handleWithHostRef))
        Assert.Equal(typeof(KeyValuePair[Uri, int64]), LayoutHostTypes.ResolveFieldHostType(mlcWithHostRef))
    }

    @Fact
    func RuntimeBackedImportedRecordStruct_UsesClrStorageSizeBeforeDynamicOracle() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System.Runtime.InteropServices;",
                    "namespace N5144Padded {",
                    "    [StructLayout(LayoutKind.Sequential, Size = 32)]",
                    "    public record struct PaddedRecord { public int Value; }",
                    "}"
                }
            ),
            assemblyName: "PaddedRecord5144"
        )
        let loaded = fixture.Load()
        let runtimeType = loaded.GetType("N5144Padded.PaddedRecord", throwOnError: true)!!
        Assert.True(ImportedTypeSymbol.TryCreateSemanticAggregate(runtimeType, nil, out var aggregate))
        Assert.NotNull(aggregate)
        Assert.NotNull(aggregate.ClrType)
        Assert.Single(aggregate.Fields)

        // Must measure 32 bytes from CLR Marshal.SizeOf, not 4 bytes from the single copied int field.
        Assert.True(StructLayoutBinder.TryGetStorageSize(aggregate, out var size))
        Assert.Equal(32, size)

        // Overlap validation detects a reference field at offset 16 overlapping the 32-byte record struct.
        let holder = MakeExplicitStruct(
            "OverlapHolder",
            ImmutableArray.Create(MakeOffsetField("Head", aggregate, 0), MakeOffsetField("Ref", TypeSymbol.String, 16))
        )
        let diagnostics = DiagnosticBag()
        StructLayoutBinder.ReportReferenceFieldOverlaps(holder, diagnostics)
        Assert.NotEmpty(diagnostics.ToImmutableArray())
    }

    @Fact
    func MixedSourceAndPrimitiveTuple_FallsBackWholeFieldToObject() {
        let tree = SyntaxTree.Parse(SourceText.From("package P\nstruct MySourceStruct { var X int64; var Y int64 }\n"))
        let scope_ = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
        let sourceStruct = scope_.Structs.Single((s StructSymbol) -> s.Name == "MySourceStruct")

        let mixedTuple = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](sourceStruct, TypeSymbol.Int64))
        let nullableMixedTuple = NullableTypeSymbol.Get(mixedTuple)
        let refNullableElemTuple = TupleTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int64, NullableTypeSymbol.Get(TypeSymbol.String))
        )
        let platformElemTuple = TupleTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int64, PlatformTypeSymbol.Get(TypeSymbol.String))
        )

        // Any unavailable or reference-nullability-bearing tuple element falls back whole-field to typeof(object),
        // preserving exact parity with TupleTypeSymbol.BuildClrType (RequiresSymbolicProjection).
        Assert.Null(refNullableElemTuple.ClrType)
        Assert.Null(platformElemTuple.ClrType)
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(mixedTuple))
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(nullableMixedTuple))
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(refNullableElemTuple))
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(platformElemTuple))

        let holder = MakePackedStruct(
            "MixedTupleHolder",
            ImmutableArray.Create(FieldSymbol("Mixed", mixedTuple, Accessibility.Public))
        )
        Assert.True(StructValue.TryGetStorageSize(holder, out var size))
        Assert.Equal(nint.Size, size)
    }

    @Fact
    func TuplesWithCompositeHostElements_PreserveValueTupleRepresentation_AndFallbackOnUnavailableParts() {
        let tree = SyntaxTree.Parse(SourceText.From("package P\nstruct LocalNode { var V int32 }\n"))
        let scope_ = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
        let localNode = scope_.Structs.Single((s StructSymbol) -> s.Name == "LocalNode")

        let sliceInt = SliceTypeSymbol.Get(TypeSymbol.Int32)
        let fixedArrayInt = ArrayTypeSymbol.Get(TypeSymbol.Int32, 4)
        let rectArrayInt = RectangularArrayTypeSymbol.Get(TypeSymbol.Int32, 2)
        let funcIntToInt = FunctionTypeSymbol.Get(ImmutableArray.Create(TypeSymbol.Int32), TypeSymbol.Int32)
        let actionVoid = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, TypeSymbol.Void)
        let mapStrInt = MapTypeSymbol.Get(TypeSymbol.String, TypeSymbol.Int32)
        let seqInt = SequenceTypeSymbol.Get(TypeSymbol.Int32)
        let asyncSeqInt = AsyncSequenceTypeSymbol.Get(TypeSymbol.Int32)
        let chanInt = ChannelTypeSymbol.Get(TypeSymbol.Int32, ChannelDirection.In)

        let tupleWithSlice = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int64, sliceInt))
        let tupleWithFixedArray = TupleTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int64, fixedArrayInt)
        )
        let tupleWithRectArray = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int64, rectArrayInt))
        let tupleWithFunc = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int64, funcIntToInt))
        let tupleWithAction = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int64, actionVoid))
        let tupleWithMap = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int64, mapStrInt))
        let tupleWithSeq = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int64, seqInt))
        let tupleWithAsyncSeq = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int64, asyncSeqInt))
        let tupleWithChan = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int64, chanInt))

        Assert.Equal(typeof(ValueTuple[int64, []int32]), LayoutHostTypes.ResolveFieldHostType(tupleWithSlice))
        Assert.Equal(typeof(ValueTuple[int64, []int32]), LayoutHostTypes.ResolveFieldHostType(tupleWithFixedArray))
        Assert.Equal(typeof(ValueTuple[int64, [,]int32]), LayoutHostTypes.ResolveFieldHostType(tupleWithRectArray))
        Assert.Equal(typeof(ValueTuple[int64, Func[int32, int32]]), LayoutHostTypes.ResolveFieldHostType(tupleWithFunc))
        Assert.Equal(typeof(ValueTuple[int64, Action]), LayoutHostTypes.ResolveFieldHostType(tupleWithAction))
        Assert.Equal(
            typeof(ValueTuple[int64, Dictionary[string, int32]]),
            LayoutHostTypes.ResolveFieldHostType(tupleWithMap)
        )
        Assert.Equal(typeof(ValueTuple[int64, IEnumerable[int32]]), LayoutHostTypes.ResolveFieldHostType(tupleWithSeq))
        Assert.Equal(
            typeof(ValueTuple[int64, IAsyncEnumerable[int32]]),
            LayoutHostTypes.ResolveFieldHostType(tupleWithAsyncSeq)
        )
        Assert.Equal(
            typeof(ValueTuple[int64, ChannelReader[int32]]),
            LayoutHostTypes.ResolveFieldHostType(tupleWithChan)
        )

        // (int64, []int32) occupies 16 bytes inline on 64-bit, not a single 8-byte object pointer.
        let sliceHolder = MakePackedStruct(
            "SliceTupleHolder",
            ImmutableArray.Create(FieldSymbol("Item", tupleWithSlice, Accessibility.Public))
        )
        Assert.True(StructValue.TryGetStorageSize(sliceHolder, out var sliceHolderSize))
        Assert.Equal(Unsafe.SizeOf[ValueTuple[int64, []int32]](), sliceHolderSize)

        // Unavailable element inside any composite falls back whole-field to typeof(object).
        let tupleWithSourceSlice = TupleTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int64, SliceTypeSymbol.Get(localNode))
        )
        let tupleWithSourceFunc = TupleTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.Int64,
                FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](localNode), TypeSymbol.Int32)
            )
        )
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(tupleWithSourceSlice))
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(tupleWithSourceFunc))
    }

    @Fact
    func ErasedImportedConstructionOverSourceTypeOrTypeParameter_FallsBackWholeField_MatchingHandleModel() {
        let tree = SyntaxTree.Parse(SourceText.From("package P\nstruct MySourceStruct { var X int64 }\n"))
        let scope_ = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
        let sourceStruct = scope_.Structs.Single((s StructSymbol) -> s.Name == "MySourceStruct")
        let sourceParam = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)

        let erasedListOverSource = ImportedTypeSymbol.GetConstructed(
            typeof(List[object]),
            typeof(List[_]),
            ImmutableArray.Create[TypeSymbol](sourceStruct)
        )
        let erasedListOverParam = ImportedTypeSymbol.GetConstructed(
            typeof(List[object]),
            typeof(List[_]),
            ImmutableArray.Create[TypeSymbol](sourceParam)
        )
        let erasedKvpOverSource = ImportedTypeSymbol.GetConstructed(
            typeof(KeyValuePair[object, int64]),
            typeof(KeyValuePair[_, _]),
            ImmutableArray.Create[TypeSymbol](sourceStruct, TypeSymbol.Int64)
        )
        let tupleWithErasedList = TupleTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](erasedListOverSource, TypeSymbol.Int64)
        )
        let tupleWithParamList = TupleTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](erasedListOverParam, TypeSymbol.Int64)
        )

        // Must reject erased constructions with source or type-parameter arguments instead of using ClrType AQN.
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(tupleWithErasedList))
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(tupleWithParamList))
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(erasedKvpOverSource))

        // Handle-backed equivalent produces the exact same whole-field fallback.
        using let resolver = HandleResolver([]string{typeof(ReferenceResolver).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let listDef = TypeOf(coreLib, "System.Collections.Generic.List`1")
        let importContext = CompilationImportContext(set)
        let handleListOverSource = importContext.GetConstructed(
            listDef,
            ImmutableArray.Create[TypeSymbol](sourceStruct)
        )
        let handleTuple = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](handleListOverSource, TypeSymbol.Int64))
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(handleTuple))

        // Positive control: symbolic List[int32] still resolves to ValueTuple<List<int>, long>.
        let symbolicListOfInt = ImportedTypeSymbol.GetConstructed(
            typeof(List[int32]),
            typeof(List[_]),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        let tupleWithIntList = TupleTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](symbolicListOfInt, TypeSymbol.Int64)
        )
        Assert.Equal(typeof(ValueTuple[List[int32], int64]), LayoutHostTypes.ResolveFieldHostType(tupleWithIntList))
    }

    @Fact
    func PrivateAssemblyLoadContextImportedStruct_RetainsRuntimeStorageSize() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System.Runtime.InteropServices;",
                    "namespace N5144PrivateAlc {",
                    "    [StructLayout(LayoutKind.Sequential, Size = 24)]",
                    "    public struct PrivateStruct { public long A; public long B; public long C; }",
                    "    [StructLayout(LayoutKind.Sequential)]",
                    "    public struct PrivatePair<T> { public T First; public long Second; public long Third; }",
                    "}"
                }
            ),
            assemblyName: "PrivateAlc5144"
        )
        // EmittedFixture.Load loads into a private collectible AssemblyLoadContext, matching DriverReferenceLoadContext.
        let loaded = fixture.Load()
        let privateStructType = loaded.GetType("N5144PrivateAlc.PrivateStruct", throwOnError: true)!!
        let privatePairOpen = loaded.GetType("N5144PrivateAlc.PrivatePair`1", throwOnError: true)!!
        let privatePairClosed = privatePairOpen.MakeGenericType(typeof(int64))

        let structSymbol = ImportedTypeSymbol.GetWithoutNullability(
            privateStructType,
            NullabilityFreeReason.TypeStructure
        )
        let constructedSymbol = ImportedTypeSymbol.GetConstructed(
            privatePairClosed,
            privatePairOpen,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int64)
        )

        Assert.Equal(privateStructType, LayoutHostTypes.ResolveFieldHostType(structSymbol))
        Assert.Equal(privatePairClosed, LayoutHostTypes.ResolveFieldHostType(constructedSymbol))

        let holder = MakePackedStruct(
            "PrivateAlcHolder",
            ImmutableArray.Create(FieldSymbol("Data", structSymbol, Accessibility.Public))
        )
        Assert.True(StructValue.TryGetStorageSize(holder, out var size))
        Assert.Equal(24, size)

        let genericHolder = MakePackedStruct(
            "PrivateAlcGenericHolder",
            ImmutableArray.Create(FieldSymbol("Pair", constructedSymbol, Accessibility.Public))
        )
        Assert.True(StructValue.TryGetStorageSize(genericHolder, out var genericSize))
        Assert.Equal(24, genericSize)
    }

    @Fact
    func TupleContainingRuntimeBackedImportedRecordStruct_PreservesInlineTupleStorage() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System.Runtime.InteropServices;",
                    "namespace N5144PaddedTuple {",
                    "    [StructLayout(LayoutKind.Sequential, Size = 32)]",
                    "    public record struct PaddedRecord { public int Value; }",
                    "}"
                }
            ),
            assemblyName: "PaddedRecordTuple5144"
        )
        let loaded = fixture.Load()
        let runtimeType = loaded.GetType("N5144PaddedTuple.PaddedRecord", throwOnError: true)!!
        Assert.True(ImportedTypeSymbol.TryCreateSemanticAggregate(runtimeType, nil, out var aggregate))
        Assert.NotNull(aggregate)

        let tuple = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](aggregate, TypeSymbol.Int64))
        let expectedHost = typeof(ValueTuple[_, _]).MakeGenericType(runtimeType, typeof(int64))
        Assert.Equal(expectedHost, LayoutHostTypes.ResolveFieldHostType(tuple))

        let holder = MakePackedStruct(
            "PaddedTupleHolder",
            ImmutableArray.Create(FieldSymbol("Item", tuple, Accessibility.Public))
        )
        Assert.True(StructValue.TryGetStorageSize(holder, out var size))
        Assert.Equal(40, size)

        // NullableTypeSymbol over the same runtime-backed aggregate preserves inline Nullable<PaddedRecord> storage.
        let nullableAggregate = NullableTypeSymbol.Get(aggregate)
        let expectedNullableHost = typeof(Nullable[_]).MakeGenericType(runtimeType)
        Assert.Equal(expectedNullableHost, LayoutHostTypes.ResolveFieldHostType(nullableAggregate))

        let nullableHolder = MakePackedStruct(
            "NullablePaddedHolder",
            ImmutableArray.Create(FieldSymbol("MaybeItem", nullableAggregate, Accessibility.Public))
        )
        Assert.True(StructValue.TryGetStorageSize(nullableHolder, out var nullableSize))
        Assert.True(
            nullableSize >= 33,
            "expected inline Nullable<PaddedRecord> storage (>= 33 bytes), got ${nullableSize}"
        )
    }

    shared {
        private func HandleResolver(paths []string) ReferenceResolver {
            using let _ = MetadataModel.Override(MetadataModelMode.Handles)
            return ReferenceResolver.WithReferences(paths)
        }

        private func TypeOf(module MetadataModule, fullName string) MetadataTypeSymbol {
            Assert.True(module.TryGetDefinition(fullName, out var handle), fullName)
            return module.GetTypeSymbol(handle)
        }

        private func MakePackedStruct(name string, fields ImmutableArray[FieldSymbol]) StructSymbol {
            let tree = SyntaxTree.Parse(SourceText.From("package P\nstruct ${name} {}\n"))
            let scope_ = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
            let symbol = scope_.Structs.Single((s StructSymbol) -> s.Name == name)
            symbol.SetLayoutMetadata(StructLayoutMetadata(LayoutKind.Sequential, pack: 1, size: nil))
            symbol.SetInstanceFieldsAndPrimaryConstructorParameters(fields, ImmutableArray[ParameterSymbol].Empty)
            return symbol
        }

        private func MakeExplicitStruct(name string, fields ImmutableArray[FieldSymbol]) StructSymbol {
            let tree = SyntaxTree.Parse(SourceText.From("package P\nstruct ${name} {}\n"))
            let scope_ = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
            let symbol = scope_.Structs.Single((s StructSymbol) -> s.Name == name)
            symbol.SetLayoutMetadata(StructLayoutMetadata(LayoutKind.Explicit, pack: nil, size: nil))
            symbol.SetInstanceFieldsAndPrimaryConstructorParameters(fields, ImmutableArray[ParameterSymbol].Empty)
            return symbol
        }

        private func MakeOffsetField(name string, type TypeSymbol, offset int32) FieldSymbol {
            let field = FieldSymbol(name, type, Accessibility.Public)
            field.SetExplicitOffset(offset)
            return field
        }
    }
}
