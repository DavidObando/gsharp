// <copyright file="Issue5144EmitCustomAttrAndTokenTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Emit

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
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Runtime.InteropServices
import System.Runtime.Loader
import System.Text
import Xunit

/// ADR-0209 PR 5b (#5144): Handle-backed `MetadataCustomAttributeEncoder`,
/// `MetadataUserTokenResolver`, `ClrInterfaceClosure.BuildFromSymbols`,
/// `ExplicitInterfaceMetadataNaming`, `AssemblyAttributeEmitter`,
/// `ConstantFieldMetadataEmitter`, and `MetadataSymbolEmitComparison` coverage.
open class Issue5144EmitCustomAttrAndTokenTests {
    // -------------------------------------------------------------------------
    // 1. CustomAttributeEncoder: All primitive types & string (empty/UTF-8/null)
    // -------------------------------------------------------------------------

    @Fact
    func CustomAttr_AllPrimitivesAndStrings_EmitExactEcma335TagsAndBytes() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let (encoder, _, _) = CreateAttrEncoder(set)

        // Exact FieldOrPropType tags (ECMA-335 II.23.3).
        Assert.Equal("02", TagHex(encoder, TypeSymbol.Bool))
        Assert.Equal("03", TagHex(encoder, TypeSymbol.Char))
        Assert.Equal("04", TagHex(encoder, TypeSymbol.Int8))
        Assert.Equal("05", TagHex(encoder, TypeSymbol.UInt8))
        Assert.Equal("06", TagHex(encoder, TypeSymbol.Int16))
        Assert.Equal("07", TagHex(encoder, TypeSymbol.UInt16))
        Assert.Equal("08", TagHex(encoder, TypeSymbol.Int32))
        Assert.Equal("09", TagHex(encoder, TypeSymbol.UInt32))
        Assert.Equal("0A", TagHex(encoder, TypeSymbol.Int64))
        Assert.Equal("0B", TagHex(encoder, TypeSymbol.UInt64))
        Assert.Equal("0C", TagHex(encoder, TypeSymbol.Float32))
        Assert.Equal("0D", TagHex(encoder, TypeSymbol.Float64))
        Assert.Equal("0E", TagHex(encoder, TypeSymbol.String))
        Assert.Equal("51", TagHex(encoder, TypeSymbol.Object))
        let sysType = set.GetTypeSymbol(set.WellKnown.TryGet("System.Type")!!)!!
        Assert.Equal("50", TagHex(encoder, sysType))

        // Core-library MetadataTypeSymbol primitives map to identical tags.
        let coreInt32 = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Int32))!!
        Assert.Equal("08", TagHex(encoder, coreInt32))

        // Exact FixedArg binary encodings for every primitive.
        Assert.Equal("01", FixedArgHex(encoder, TypeSymbol.Bool, true))
        Assert.Equal("00", FixedArgHex(encoder, TypeSymbol.Bool, false))
        Assert.Equal("4100", FixedArgHex(encoder, TypeSymbol.Char, 'A'))
        Assert.Equal("FE", FixedArgHex(encoder, TypeSymbol.Int8, int8(-2)))
        Assert.Equal("FE", FixedArgHex(encoder, TypeSymbol.UInt8, uint8(254)))
        Assert.Equal("FEFF", FixedArgHex(encoder, TypeSymbol.Int16, int16(-2)))
        Assert.Equal("3412", FixedArgHex(encoder, TypeSymbol.UInt16, uint16(0x1234)))
        Assert.Equal("78563412", FixedArgHex(encoder, TypeSymbol.Int32, 0x12345678))
        Assert.Equal("EFCDAB89", FixedArgHex(encoder, TypeSymbol.UInt32, 0x89ABCDEFu))
        Assert.Equal("0102030405060708", FixedArgHex(encoder, TypeSymbol.Int64, int64(0x0807060504030201)))
        Assert.Equal("F0DEBC9A78563412", FixedArgHex(encoder, TypeSymbol.UInt64, uint64(0x123456789ABCDEF0ul)))
        Assert.Equal("0000C03F", FixedArgHex(encoder, TypeSymbol.Float32, float32(1.5)))
        Assert.Equal("000000000000F83F", FixedArgHex(encoder, TypeSymbol.Float64, 1.5))

        // Strings: empty (0x00), null (0xFF), and multi-byte UTF-8 ("café✓": 8 UTF-8 bytes).
        Assert.Equal("00", FixedArgHex(encoder, TypeSymbol.String, ""))
        Assert.Equal("FF", FixedArgHex(encoder, TypeSymbol.String, nil))
        let utf8Expected = BlobBuilder()
        utf8Expected.WriteSerializedString("café✓")
        Assert.Equal(Convert.ToHexString(utf8Expected.ToArray()), FixedArgHex(encoder, TypeSymbol.String, "café✓"))
    }

    // -------------------------------------------------------------------------
    // 2. CustomAttributeEncoder: Serialized System.Type (SerString) parity
    // -------------------------------------------------------------------------

    @Fact
    func CustomAttr_SerializedTypeNames_MatchClrAssemblyQualifiedNamesAcrossAllShapes() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        // Faithful mode resolves built-in TypeSymbols against the target reference set's core library.
        let (encoder, _, _) = CreateAttrEncoder(set, compilationAssemblyName: "App5144", legacyParity: false)

        // Primitives & built-ins match the reference set's exact AssemblyQualifiedName.
        Assert.True(resolver.TryResolveType("System.Int32", out var clrInt))
        Assert.True(resolver.TryResolveType("System.String", out var clrStr))
        Assert.True(resolver.TryResolveType("System.Decimal", out var clrDec))
        Assert.True(resolver.TryResolveType("System.Collections.Generic.List`1", out var clrListDef))
        Assert.True(resolver.TryResolveType("System.Collections.Generic.Dictionary`2", out var clrDictDef))
        Assert.True(resolver.TryResolveType("System.Nullable`1", out var clrNullableDef))

        Assert.Equal(clrInt.AssemblyQualifiedName, encoder.GetSerializedTypeName(TypeSymbol.Int32))
        Assert.Equal(clrStr.AssemblyQualifiedName, encoder.GetSerializedTypeName(TypeSymbol.String))
        Assert.Equal(clrDec.AssemblyQualifiedName, encoder.GetSerializedTypeName(TypeSymbol.Decimal))

        // Generic instantiations & nested generics.
        let listDef = set.GetTypeSymbol(set.TryResolveName("System.Collections.Generic.List`1")!!)!!
        let dictDef = set.GetTypeSymbol(set.TryResolveName("System.Collections.Generic.Dictionary`2")!!)!!
        let listInt = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let clrListInt = clrListDef.MakeGenericType(clrInt)
        Assert.Equal(clrListInt.AssemblyQualifiedName, encoder.GetSerializedTypeName(listInt))

        let dictStrListInt = set.GetConstructed(dictDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String, listInt))
        let clrDictStrListInt = clrDictDef.MakeGenericType(clrStr, clrListInt)
        Assert.Equal(clrDictStrListInt.AssemblyQualifiedName, encoder.GetSerializedTypeName(dictStrListInt))

        // Nullable<int> (value-type) vs string? (reference-type stripped).
        Assert.Equal(
            clrNullableDef.MakeGenericType(clrInt).AssemblyQualifiedName,
            encoder.GetSerializedTypeName(NullableTypeSymbol.Get(TypeSymbol.Int32))
        )
        Assert.Equal(
            clrStr.AssemblyQualifiedName,
            encoder.GetSerializedTypeName(NullableTypeSymbol.Get(TypeSymbol.String))
        )
        Assert.Equal(
            clrStr.AssemblyQualifiedName,
            encoder.GetSerializedTypeName(PlatformTypeSymbol.Get(TypeSymbol.String))
        )

        // Arrays: vector [], rank-1 non-vector [*], rank-2 [,], jagged [][,] and [,][], pointers *.
        Assert.Equal(
            clrInt.MakeArrayType().AssemblyQualifiedName,
            encoder.GetSerializedTypeName(set.GetArray(TypeSymbol.Int32))
        )
        Assert.Equal(
            clrInt.MakeArrayType(1).AssemblyQualifiedName,
            encoder.GetSerializedTypeName(set.GetNonVectorArray(TypeSymbol.Int32))
        )
        Assert.Equal(
            clrInt.MakeArrayType(2).AssemblyQualifiedName,
            encoder.GetSerializedTypeName(RectangularArrayTypeSymbol.Get(TypeSymbol.Int32, 2))
        )
        let vecOf2D = set.GetArray(RectangularArrayTypeSymbol.Get(TypeSymbol.Int32, 2))
        Assert.Equal(
            clrInt.MakeArrayType(2).MakeArrayType().AssemblyQualifiedName,
            encoder.GetSerializedTypeName(vecOf2D)
        )
        let twoDOfVec = RectangularArrayTypeSymbol.Get(set.GetArray(TypeSymbol.Int32), 2)
        Assert.Equal(
            clrInt.MakeArrayType().MakeArrayType(2).AssemblyQualifiedName,
            encoder.GetSerializedTypeName(twoDOfVec)
        )
        Assert.Equal(
            clrInt.MakePointerType().AssemblyQualifiedName,
            encoder.GetSerializedTypeName(PointerTypeSymbol.Get(TypeSymbol.Int32))
        )

        // Deep jagged array (depth 128) encodes iteratively without overflowing the call stack.
        var deep TypeSymbol = TypeSymbol.Int32
        for var i = 0; i < 128; i++ {
            deep = set.GetArray(deep)
        }
        let deepSerialized = encoder.GetSerializedTypeName(deep)
        Assert.StartsWith("System.Int32" + string.Concat(Enumerable.Repeat("[]", 128)) + ", ", deepSerialized)

        // Mixed imported+source generic: List<MySourceStruct> qualifies source arg with compilation assembly.
        let srcTree = SyntaxTree.Parse(SourceText.From("package DemoPkg\nstruct MySourceStruct { var X int32 }\n"))
        using let srcComp = Compilation(resolver, ownsReferences: false, srcTree)
        let srcStruct = srcComp.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "MySourceStruct")
        let importCtx = srcComp.GetImportContext()!!
        let listOfSrc = importCtx.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](srcStruct))
        let listOfSrcName = encoder.GetSerializedTypeName(listOfSrc)
        Assert.Contains("[[DemoPkg.MySourceStruct, App5144]]", listOfSrcName)
        Assert.StartsWith("System.Collections.Generic.List`1[[DemoPkg.MySourceStruct, App5144]], ", listOfSrcName)
    }

    @Fact
    func CustomAttr_SerializedTypeNames_NonCoreAssemblyNestedAndEscapedNames_MatchReflection() {
        let pe = BuildPeImageWithIdentity(
            "CustomLib5144",
            Version(3, 4, 5, 6),
            "fr-FR",
            ImmutableArray[uint8].Empty,
            (mb MetadataBuilder, _ EntityHandle, objRef EntityHandle) -> {
                let outer = mb.AddTypeDefinition(
                    TypeAttributes.Public | TypeAttributes.Class,
                    mb.GetOrAddString("N5144"),
                    mb.GetOrAddString("Outer`1"),
                    objRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
                mb.AddGenericParameter(outer, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
                let nested = mb.AddTypeDefinition(
                    TypeAttributes.NestedPublic | TypeAttributes.Class,
                    default(StringHandle),
                    mb.GetOrAddString("Inner,Special"),
                    objRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
                mb.AddGenericParameter(nested, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
                mb.AddNestedType(nested, outer)
            }
        )
        using let resolver = DefaultHandleResolver()
        let combined = BuildSetWithExtraImage(resolver.ImageSet!!, pe)
        let (encoder, _, _) = CreateAttrEncoder(combined, legacyParity: false)
        let nestedDef = combined.GetTypeSymbol(
            combined.TryResolveNameInAssembly("CustomLib5144", "N5144.Outer`1+Inner\\,Special")!!
        )!!
        let constructed = combined.GetConstructed(nestedDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let serialized = encoder.GetSerializedTypeName(constructed)
        Assert.True(resolver.TryResolveType("System.Int32", out var clrInt))
        let expectedIntAqn = clrInt.AssemblyQualifiedName!!
        Assert.Equal(
            "N5144.Outer`1+Inner\\,Special[[" +
                expectedIntAqn +
                "]], CustomLib5144, Version=3.4.5.6, Culture=fr-FR, PublicKeyToken=null",
            serialized
        )
    }

    // -------------------------------------------------------------------------
    // 3. CustomAttributeEncoder: Enums (byte/long/constructed nested) & legacy vs faithful parity
    // -------------------------------------------------------------------------

    @Fact
    func CustomAttr_EnumsAndLegacyParitySwitch_EncodeExactWidthsAndHonorSwitch() {
        let pe = BuildSyntheticEnumAndAttrPe()
        using let resolver = DefaultHandleResolver()
        let set = BuildSetWithExtraImage(resolver.ImageSet!!, pe)
        let (legacyEncoder, _, _) = CreateAttrEncoder(set, legacyParity: true)
        let (faithfulEncoder, _, _) = CreateAttrEncoder(set, legacyParity: false)

        let byteEnum = set.GetTypeSymbol(set.TryResolveNameInAssembly("EnumAttrLib5144", "E5144.ByteEnum")!!)!!
        let longEnum = set.GetTypeSymbol(set.TryResolveNameInAssembly("EnumAttrLib5144", "E5144.LongEnum")!!)!!
        let nestedUShortDef = set.GetTypeSymbol(
            set.TryResolveNameInAssembly("EnumAttrLib5144", "E5144.Outer`1+NestedUShortEnum")!!
        )!!
        let nestedUShortConstructed = set.GetConstructed(
            nestedUShortDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        let malformedEnum = set.GetTypeSymbol(
            set.TryResolveNameInAssembly("EnumAttrLib5144", "E5144.MalformedEnum")!!
        )!!

        // Non-int32 underlying types.
        Assert.True(legacyEncoder.TryGetEnumUnderlyingType(byteEnum, out var byteUnderlying))
        Assert.Same(TypeSymbol.UInt8, byteUnderlying)
        Assert.Equal("2A", FixedArgHex(legacyEncoder, byteEnum, uint8(0x2A)))

        Assert.True(legacyEncoder.TryGetEnumUnderlyingType(longEnum, out var longUnderlying))
        Assert.Same(TypeSymbol.Int64, longUnderlying)
        Assert.Equal("0102030405060708", FixedArgHex(legacyEncoder, longEnum, int64(0x0807060504030201)))

        // Constructed nested enum: underlying ushort (2 bytes) + 0x55 tag includes [[System.Int32, ...]].
        Assert.True(legacyEncoder.TryGetEnumUnderlyingType(nestedUShortConstructed, out var nestedUnderlying))
        Assert.Same(TypeSymbol.UInt16, nestedUnderlying)
        Assert.Equal("3412", FixedArgHex(legacyEncoder, nestedUShortConstructed, uint16(0x1234)))
        let nestedTagBytes = TagBytes(legacyEncoder, nestedUShortConstructed)
        Assert.Equal(uint8(0x55), nestedTagBytes[0])
        let nestedTagText = Encoding.UTF8.GetString(nestedTagBytes)
        Assert.Contains("E5144.Outer`1+NestedUShortEnum[[System.Int32,", nestedTagText)

        // ADR-0209 §13 Fallback #1: Malformed enum without value__ -> int32 in legacyParity, throws in faithful.
        Assert.True(legacyEncoder.TryGetEnumUnderlyingType(malformedEnum, out var malformedUnderlying))
        Assert.Same(TypeSymbol.Int32, malformedUnderlying)
        Assert.Throws[InvalidOperationException](
            () -> {
                let _ = faithfulEncoder.TryGetEnumUnderlyingType(malformedEnum, out _)
            }
        )

        // ADR-0209 §13 Fallback #2: Unsupported ctor param type (System.Guid) -> Object (0x1C) vs throws.
        let guidSym = set.GetTypeSymbol(set.TryResolveName("System.Guid")!!)!!
        let legacyCtorBlob = BlobBuilder()
        legacyEncoder.EncodeAttributeConstructorSignature(legacyCtorBlob, ImmutableArray.Create[TypeSymbol](guidSym))
        // 0x20 (HASTHIS), 0x01 (1 param), 0x01 (VOID), 0x1C (OBJECT fallback).
        Assert.Equal("2001011C", Convert.ToHexString(legacyCtorBlob.ToArray()))
        Assert.Throws[NotSupportedException](
            () -> {
                let b = BlobBuilder()
                faithfulEncoder.EncodeAttributeConstructorSignature(b, ImmutableArray.Create[TypeSymbol](guidSym))
            }
        )

        // ADR-0209 §13 Fallback #3: Unsupported FieldOrPropType (System.Guid) -> STRING (0x0E) vs throws.
        Assert.Equal("0E", TagHex(legacyEncoder, guidSym))
        Assert.Throws[NotSupportedException](
            () -> {
                let b = BlobBuilder()
                faithfulEncoder.WriteFieldOrPropertyType(b, guidSym)
            }
        )

        // ADR-0209 §13 Fallback #4: Unsupported FixedArg (System.Guid) -> SerString vs throws.
        let expectedFallback = BlobBuilder()
        expectedFallback.WriteSerializedString("abc")
        Assert.Equal(Convert.ToHexString(expectedFallback.ToArray()), FixedArgHex(legacyEncoder, guidSym, "abc"))
        Assert.Throws[NotSupportedException](
            () -> {
                let b = BlobBuilder()
                faithfulEncoder.WriteFixedArg(b, guidSym, "abc")
            }
        )

        // Nullable imported enum (`ByteEnum?`, `Outer<int>.NestedUShortEnum?`) is a value-type Nullable<E>
        // and NOT a valid ECMA-335 II.23.3 attribute member type; UnwrapAttributeType must NOT strip its
        // NullableTypeSymbol wrapper, and faithful encoding must reject `nil` instead of writing enum zero.
        let nullableByteEnum = NullableTypeSymbol.Get(byteEnum)
        let nullableNestedEnum = NullableTypeSymbol.Get(nestedUShortConstructed)
        Assert.False(legacyEncoder.IsValidAttributeMemberType(nullableByteEnum))
        Assert.False(faithfulEncoder.IsValidAttributeMemberType(nullableByteEnum))
        Assert.False(faithfulEncoder.IsValidAttributeMemberType(nullableNestedEnum))
        Assert.False(faithfulEncoder.TryGetEnumUnderlyingType(nullableByteEnum, out _))
        Assert.Throws[NotSupportedException](
            () -> {
                let b = BlobBuilder()
                faithfulEncoder.WriteFixedArg(b, nullableByteEnum, nil)
            }
        )
        Assert.Throws[NotSupportedException](
            () -> {
                let b = BlobBuilder()
                faithfulEncoder.WriteFieldOrPropertyType(b, nullableByteEnum)
            }
        )
        Assert.Throws[NotSupportedException](
            () -> {
                let b = BlobBuilder()
                faithfulEncoder.EncodeAttributeConstructorSignature(
                    b,
                    ImmutableArray.Create[TypeSymbol](nullableByteEnum)
                )
            }
        )
    }

    // -------------------------------------------------------------------------
    // 4. CustomAttributeEncoder: SZARRAY, boxed object, FIELD/PROPERTY named args, assembly helpers
    // -------------------------------------------------------------------------

    @Fact
    func CustomAttr_SzArrayBoxedObjectNamedFieldAndProperty_EmitExactEcma335Blobs() {
        let pe = BuildSyntheticEnumAndAttrPe()
        using let resolver = DefaultHandleResolver()
        let set = BuildSetWithExtraImage(resolver.ImageSet!!, pe)
        let (encoder, mb, _) = CreateAttrEncoder(set)

        let byteEnum = set.GetTypeSymbol(set.TryResolveNameInAssembly("EnumAttrLib5144", "E5144.ByteEnum")!!)!!
        let sysType = set.GetTypeSymbol(set.WellKnown.TryGet("System.Type")!!)!!
        let intArray = set.GetArray(TypeSymbol.Int32)
        let strArray = set.GetArray(TypeSymbol.String)
        let enumArray = set.GetArray(byteEnum)

        // SZARRAY: null (FFFFFFFF), empty (00000000), populated int[], string[] with null, byte-enum[].
        Assert.Equal("FFFFFFFF", FixedArgHex(encoder, intArray, nil))
        Assert.Equal("00000000", FixedArgHex(encoder, intArray, []int32{}))
        Assert.Equal("020000000100000002000000", FixedArgHex(encoder, intArray, []int32{1, 2}))
        Assert.Equal("020000000161FF", FixedArgHex(encoder, strArray, []string? {"a", nil}))
        Assert.Equal("020000000509", FixedArgHex(encoder, enumArray, []uint8{uint8(5), uint8(9)}))

        // Boxed object tagged args: null, int32, string, TypeSymbol, int[], BoundAttributeArgument(enum),
        // BoundAttributeArgument(enum[]), BoundAttributeArgument(typed null System.Type).
        Assert.Equal("0EFF", FixedArgHex(encoder, TypeSymbol.Object, nil))
        Assert.Equal("0807000000", FixedArgHex(encoder, TypeSymbol.Object, 7))
        Assert.Equal("0E026869", FixedArgHex(encoder, TypeSymbol.Object, "hi"))
        let boxedTypeExpected = BlobBuilder()
        boxedTypeExpected.WriteByte(0x50)
        boxedTypeExpected.WriteSerializedString(typeof(int32).AssemblyQualifiedName)
        Assert.Equal(
            Convert.ToHexString(boxedTypeExpected.ToArray()),
            FixedArgHex(encoder, TypeSymbol.Object, TypeSymbol.Int32)
        )
        Assert.Equal("1D080100000009000000", FixedArgHex(encoder, TypeSymbol.Object, []int32{9}))

        let boxedEnumArg = BoundAttributeArgument(nil, uint8(3), byteEnum)
        let boxedEnumExpected = BlobBuilder()
        boxedEnumExpected.WriteByte(0x55)
        boxedEnumExpected.WriteSerializedString(encoder.GetSerializedTypeName(byteEnum))
        boxedEnumExpected.WriteByte(3)
        Assert.Equal(
            Convert.ToHexString(boxedEnumExpected.ToArray()),
            FixedArgHex(encoder, TypeSymbol.Object, boxedEnumArg)
        )

        let boxedEnumArrayArg = BoundAttributeArgument(nil, []uint8{uint8(4)}, enumArray)
        let boxedEnumArrayExpected = BlobBuilder()
        boxedEnumArrayExpected.WriteByte(0x1D)
        boxedEnumArrayExpected.WriteByte(0x55)
        boxedEnumArrayExpected.WriteSerializedString(encoder.GetSerializedTypeName(byteEnum))
        boxedEnumArrayExpected.WriteInt32(1)
        boxedEnumArrayExpected.WriteByte(4)
        Assert.Equal(
            Convert.ToHexString(boxedEnumArrayExpected.ToArray()),
            FixedArgHex(encoder, TypeSymbol.Object, boxedEnumArrayArg)
        )

        let boxedNullSysType = BoundAttributeArgument(nil, nil, sysType)
        Assert.Equal("50FF", FixedArgHex(encoder, TypeSymbol.Object, boxedNullSysType))

        // Named arguments: TryResolveImportedNamedMember + FIELD (0x53) & PROPERTY (0x54) on synthetic attribute.
        let attrSym = set.GetTypeSymbol(set.TryResolveNameInAssembly("EnumAttrLib5144", "E5144.SampleAttribute")!!)!!
        Assert.True(
            encoder.TryResolveImportedNamedMember(
                attrSym,
                "TagField",
                out var fieldType,
                out var fieldIsProp,
                out var fieldName
            )
        )
        Assert.False(fieldIsProp)
        Assert.Equal("TagField", fieldName)
        Assert.Same(TypeSymbol.Int32, fieldType)

        Assert.True(
            encoder.TryResolveImportedNamedMember(
                attrSym,
                "LabelProp",
                out var propType,
                out var propIsProp,
                out var propName
            )
        )
        Assert.True(propIsProp)
        Assert.Equal("LabelProp", propName)
        Assert.Same(TypeSymbol.String, propType)

        let namedBlob = BlobBuilder()
        encoder.WriteNamedFieldArg(namedBlob, attrSym.GetFields("TagField")[0], 42)
        encoder.WriteNamedPropertyArg(namedBlob, attrSym.GetProperties("LabelProp")[0], "ok")
        let expectedNamed = BlobBuilder()
        expectedNamed.WriteByte(0x53)
        expectedNamed.WriteByte(0x08)
        expectedNamed.WriteSerializedString("TagField")
        expectedNamed.WriteInt32(42)
        expectedNamed.WriteByte(0x54)
        expectedNamed.WriteByte(0x0E)
        expectedNamed.WriteSerializedString("LabelProp")
        expectedNamed.WriteSerializedString("ok")
        Assert.Equal(Convert.ToHexString(expectedNamed.ToArray()), Convert.ToHexString(namedBlob.ToArray()))

        // EmitCustomAttribute end-to-end row creation (constructor MemberRef + value blob).
        let ctor = attrSym.Constructors[0]
        let handle = encoder.EmitCustomAttribute(
            EntityHandle.AssemblyDefinition,
            ctor,
            attrSym,
            []object? {uint8(7)},
            ImmutableArray.Create(
                (
                    IsProperty: false,
                    Name: "TagField",
                    Type: cast[TypeSymbol](TypeSymbol.Int32),
                    Value: cast[object?](42)
                ),
                (
                    IsProperty: true,
                    Name: "LabelProp",
                    Type: cast[TypeSymbol](TypeSymbol.String),
                    Value: cast[object?]("ok")
                )
            )
        )
        Assert.False(handle.IsNil)
        Assert.Equal(1, mb.GetRowCount(TableIndex.CustomAttribute))
        Assert.Equal(1, mb.GetRowCount(TableIndex.MemberRef))
    }

    @Fact
    func CustomAttr_AssemblyAndDecimalConstantHelpers_EmitExactMetadataWithoutReflection() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let (encoder, mb, _) = CreateAttrEncoder(set)

        let h1 = encoder.EmitParameterlessAttribute(
            EntityHandle.AssemblyDefinition,
            "System.Runtime.CompilerServices.ReferenceAssemblyAttribute"
        )
        let h2 = encoder.EmitStringAttribute(
            EntityHandle.AssemblyDefinition,
            "System.Reflection.AssemblyInformationalVersionAttribute",
            "1.2.3-test"
        )
        let h3 = encoder.EmitStringPairAttribute(
            EntityHandle.AssemblyDefinition,
            "System.Reflection.AssemblyMetadataAttribute",
            "Key",
            "Val"
        )
        let h4 = encoder.EmitDebuggableAttribute(EntityHandle.AssemblyDefinition, optimize: true)
        let h5 = encoder.EmitDebuggableAttribute(EntityHandle.AssemblyDefinition, optimize: false)
        let h6 = encoder.EmitDecimalConstantAttribute(EntityHandle.AssemblyDefinition, decimal(-12.34m))

        Assert.False(h1.IsNil)
        Assert.False(h2.IsNil)
        Assert.False(h3.IsNil)
        Assert.False(h4.IsNil)
        Assert.False(h5.IsNil)
        Assert.False(h6.IsNil)
        Assert.Equal(6, mb.GetRowCount(TableIndex.CustomAttribute))
        // h4 and h5 share the exact same DebuggableAttribute..ctor(DebuggingModes) MemberRef row.
        Assert.Equal(5, mb.GetRowCount(TableIndex.MemberRef))
    }

    // -------------------------------------------------------------------------
    // 5. MetadataUserTokenResolver: TypeDef/TypeRef/TypeSpec/MemberRef/MethodSpec & mixed source args
    // -------------------------------------------------------------------------

    @Fact
    func UserTokenResolver_ImportedMixedSourceCompositesMembersAndByRef_ResolveExactHandles() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let mb = MetadataBuilder()
        let rows = MetadataRowInterner(mb)
        let cache = MetadataTokenCache()
        let remaps = GenericRemapState()
        let emitter = MetadataSymbolEmitter(mb, rows, cache, set, remaps, legacyModifierParity: true)
        let tokenResolver = MetadataUserTokenResolver(mb, rows, cache, emitter)

        // Register a source-declared struct TypeDef so mixed imported+source generics resolve cleanly.
        let srcTree = SyntaxTree.Parse(SourceText.From("package Demo\nstruct SrcPoint { var X int32 }\n"))
        using let srcComp = Compilation(resolver, ownsReferences: false, srcTree)
        let srcStruct = srcComp.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "SrcPoint")
        let importCtx = srcComp.GetImportContext()!!
        let srcTypeDef = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
            mb.GetOrAddString("Demo"),
            mb.GetOrAddString("SrcPoint"),
            emitter.GetTypeReference(set.GetTypeSymbol(set.WellKnown.Get(SpecialType.ValueType))!!),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        cache.StructTypeDefs[srcStruct] = srcTypeDef

        // 1. Source non-generic -> TypeDef; Imported def -> TypeRef; Nested imported -> TypeRef.
        Assert.Equal(EntityHandle(srcTypeDef), tokenResolver.ResolveTypeToken(srcStruct))
        let listDef = set.GetTypeSymbol(set.TryResolveName("System.Collections.Generic.List`1")!!)!!
        let listDefToken = tokenResolver.ResolveTypeToken(listDef)
        Assert.Equal(HandleKind.TypeReference, listDefToken.Kind)
        Assert.Equal(listDefToken, tokenResolver.ResolveTypeToken(listDef))

        let enumeratorDef = set.GetTypeSymbol(set.TryResolveName("System.Collections.Generic.List`1+Enumerator")!!)!!
        Assert.Equal(HandleKind.TypeReference, tokenResolver.ResolveTypeToken(enumeratorDef).Kind)

        // 2. Mixed source+imported generic List<SrcPoint> -> TypeSpec referencing srcTypeDef.
        let listOfSrc = importCtx.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](srcStruct))
        let listOfSrcToken = tokenResolver.ResolveTypeToken(listOfSrc)
        Assert.Equal(HandleKind.TypeSpecification, listOfSrcToken.Kind)
        Assert.Equal(listOfSrcToken, tokenResolver.ResolveTypeToken(listOfSrc))

        // 3. Arrays ([] / [*] / [,]), pointer (*), Nullable<int>, and function pointers (runtime vs exact).
        Assert.Equal(HandleKind.TypeSpecification, tokenResolver.ResolveTypeToken(importCtx.GetArray(srcStruct)).Kind)
        Assert.Equal(
            HandleKind.TypeSpecification,
            tokenResolver.ResolveTypeToken(set.GetNonVectorArray(TypeSymbol.Int32)).Kind
        )
        Assert.Equal(
            HandleKind.TypeSpecification,
            tokenResolver.ResolveTypeToken(RectangularArrayTypeSymbol.Get(TypeSymbol.Int32, 2)).Kind
        )
        Assert.Equal(
            HandleKind.TypeSpecification,
            tokenResolver.ResolveTypeToken(PointerTypeSymbol.Get(TypeSymbol.Int32)).Kind
        )
        Assert.Equal(
            HandleKind.TypeSpecification,
            tokenResolver.ResolveTypeToken(NullableTypeSymbol.Get(TypeSymbol.Int32)).Kind
        )
        // Reference-type nullable strips cleanly to the underlying TypeRef.
        Assert.Equal(
            tokenResolver.ResolveTypeToken(TypeSymbol.String),
            tokenResolver.ResolveTypeToken(NullableTypeSymbol.Get(TypeSymbol.String))
        )

        let fnPtr = FunctionPointerTypeSymbol.GetManaged(
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
            TypeSymbol.Bool
        )
        Assert.Equal(HandleKind.TypeReference, tokenResolver.ResolveTypeToken(fnPtr).Kind)
        Assert.Equal(HandleKind.TypeSpecification, tokenResolver.ResolveExactTypeToken(fnPtr).Kind)

        // 4. ByRefTypeSymbol: ResolveTypeToken fails loudly (ECMA-335 II.23.2.14);
        // ResolveByRefElementToken & ResolveMemberParentToken unwrap cleanly.
        let byRefSrc = ByRefTypeSymbol.Get(srcStruct)
        Assert.Throws[InvalidOperationException](
            () -> {
                let _ = tokenResolver.ResolveTypeToken(byRefSrc)
            }
        )
        Assert.Equal(EntityHandle(srcTypeDef), tokenResolver.ResolveByRefElementToken(byRefSrc))
        Assert.Equal(EntityHandle(srcTypeDef), tokenResolver.ResolveMemberParentToken(byRefSrc))

        // 5. MemberRef (ctor, method, field, property accessor) & MethodSpec (generic method instantiation).
        let listCtor = listDef.Constructors.First((c MetadataMethodSymbol) -> c.Signature.Parameters.IsEmpty)
        let listCtorToken = tokenResolver.ResolveConstructorToken(listCtor, listOfSrc)
        Assert.Equal(HandleKind.MemberReference, EntityHandle(listCtorToken).Kind)
        Assert.Equal(listCtorToken, tokenResolver.ResolveConstructorToken(listCtor, listOfSrc))

        let listAdd = listDef.GetMethods("Add").First((m MetadataMethodSymbol) -> m.Signature.Parameters.Length == 1)
        let listAddToken = tokenResolver.ResolveMethodToken(listAdd, listOfSrc)
        Assert.Equal(HandleKind.MemberReference, listAddToken.Kind)

        // Property accessor (Count getter).
        let countProp = listDef.GetProperties("Count")[0]
        let countGetter = tokenResolver.ResolvePropertyAccessorToken(countProp, false, listOfSrc)
        Assert.NotNull(countGetter)
        Assert.Equal(HandleKind.MemberReference, EntityHandle(countGetter!!).Kind)
        Assert.Null(tokenResolver.ResolvePropertyAccessorToken(countProp, true, listOfSrc))

        // Generic method MethodSpec: List<SrcPoint>.ConvertAll<string>(...).
        let convertAll = listDef.GetMethods("ConvertAll")[0]
        let convertAllSpec = tokenResolver.ResolveMethodToken(
            convertAll,
            listOfSrc,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
        )
        Assert.Equal(HandleKind.MethodSpecification, convertAllSpec.Kind)
        Assert.Equal(
            convertAllSpec,
            tokenResolver.ResolveMethodToken(
                convertAll,
                listOfSrc,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
            )
        )

        // Imported field MemberRef: ValueTuple<int, SrcPoint>.Item2.
        let vt2Def = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.ValueTuple2))!!
        let vt2Constructed = importCtx.GetConstructed(
            vt2Def,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, srcStruct)
        )
        let item2Field = vt2Def.GetFields("Item2")[0]
        let item2Ref = tokenResolver.ResolveFieldToken(item2Field, vt2Constructed)
        Assert.Equal(HandleKind.MemberReference, EntityHandle(item2Ref).Kind)

        // Symbolic substituted return helpers without reflection.
        let enumDef = set.GetTypeSymbol(set.TryResolveName("System.Collections.Generic.IEnumerator`1")!!)!!
        let enumOfSrc = importCtx.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](srcStruct))
        let currentProp = enumDef.GetProperties("Current")[0]
        Assert.True(
            MetadataUserTokenResolver.TryGetSymbolicSubstitutedPropertyReturn(
                set,
                enumOfSrc,
                currentProp,
                out var subPropRet,
                importCtx
            )
        )
        Assert.Same(srcStruct, subPropRet)

        let arrayDef = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Array))!!
        let emptyMethod = arrayDef.GetMethods("Empty")[0]
        Assert.True(
            MetadataUserTokenResolver.TryGetSymbolicSubstitutedMethodReturn(
                set,
                nil,
                emptyMethod,
                ImmutableArray.Create[TypeSymbol](srcStruct),
                out var subMethodRet,
                importCtx
            )
        )
        Assert.True(
            subMethodRet is MetadataArrayTypeSymbol arr && arr.IsVector && object.ReferenceEquals(
                arr.ElementType,
                srcStruct
            )
        )
    }

    // -------------------------------------------------------------------------
    // 6. ClrInterfaceClosure & ExplicitInterfaceMetadataNaming
    // -------------------------------------------------------------------------

    @Fact
    func ClrInterfaceClosure_DeepGenericNonFlattenedDiamondHierarchy_PreservesDeterministicBfsAndDedup() {
        let pe = BuildSyntheticInterfaceHierarchyPe()
        using let resolver = DefaultHandleResolver()
        let set = BuildSetWithExtraImage(resolver.ImageSet!!, pe)
        let mb = MetadataBuilder()
        let emitter = MetadataSymbolEmitter(mb, MetadataRowInterner(mb), MetadataTokenCache(), set)

        let derivedDef = set.GetTypeSymbol(set.TryResolveNameInAssembly("IfaceLib5144", "I5144.IDerived`1")!!)!!
        let derivedInt = set.GetConstructed(derivedDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let closure = ClrInterfaceClosure.BuildFromSymbols(set, ImmutableArray.Create[TypeSymbol](derivedInt), emitter)

        let keys = closure.SymbolEntries.Select((t TypeSymbol) -> MetadataTypeKeys.Of(t)).ToArray()
        Assert.NotEmpty(keys)
        // Exact deterministic BFS order with diamond dedup (IBase<int> appears once; IRoot appears once):
        // Level 0: IDerived<int>
        // Level 1: IMiddle<List<int>>, IBase<int>
        // Level 2: IBase<List<int>>, IRoot
        Assert.Equal(
            []string{
                "IfaceLib5144!I5144.IDerived`1<System.Int32>",
                "IfaceLib5144!I5144.IMiddle`1<System.Runtime!System.Collections.Generic.IEnumerable`1<System.Int32>>",
                "IfaceLib5144!I5144.IBase`1<System.Int32>",
                "IfaceLib5144!I5144.IBase`1<System.Runtime!System.Collections.Generic.IEnumerable`1<System.Int32>>",
                "IfaceLib5144!I5144.IRoot"
            },
            keys
        )

        // Structural fallback (symbolEmitter == nil) yields the exact same ordered closure.
        let structuralClosure = ClrInterfaceClosure.BuildFromSymbols(set, ImmutableArray.Create[TypeSymbol](derivedInt))
        Assert.Equal(keys, structuralClosure.SymbolEntries.Select((t TypeSymbol) -> MetadataTypeKeys.Of(t)).ToArray())
    }

    @Fact
    func ExplicitInterfaceMetadataNaming_HandleBackedNestedGenericArrayTupleAndEscaped_MatchReflectionByteForByte() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!

        // Non-generic interface.
        let dispDef = set.GetTypeSymbol(set.TryResolveName("System.IDisposable")!!)!!
        Assert.Equal(
            ExplicitInterfaceMetadataNaming.GetMetadataName(
                "Dispose",
                TypeSymbol.FromClrTypeWithoutNullability(typeof(IDisposable), NullabilityFreeReason.TypeStructure)
            ),
            ExplicitInterfaceMetadataNaming.GetMetadataName("Dispose", dispDef)
        )
        Assert.Equal("System.IDisposable.Dispose", ExplicitInterfaceMetadataNaming.GetMetadataName("Dispose", dispDef))

        // Generic interface over primitive, nested generic, SZ-array, rank-2 array, and tuple (including 8+ TRest).
        let enumDef = set.GetTypeSymbol(set.TryResolveName("System.Collections.Generic.IEnumerable`1")!!)!!
        let enumInt = set.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let refEnumInt = ImportedTypeSymbol.GetConstructed(
            typeof(IEnumerable[int32]),
            typeof(IEnumerable[_]),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        Assert.Equal(
            ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", refEnumInt),
            ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", enumInt)
        )
        Assert.Equal(
            "System.Collections.Generic.IEnumerable`1[int32].GetEnumerator",
            ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", enumInt)
        )

        // Core-library MetadataTypeSymbol primitive inside ConstructedMetadataTypeSymbol formats identically to built-in int32.
        let coreInt = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Int32))!!
        let enumCoreInt = set.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](coreInt))
        Assert.Equal(
            "System.Collections.Generic.IEnumerable`1[int32].GetEnumerator",
            ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", enumCoreInt)
        )

        // Imported 1D array arguments match legacy ClrType.FullName spelling (System.Int32[], System.Int32[*]).
        Assert.True(resolver.TryResolveType("System.Int32", out var clrInt))
        Assert.True(resolver.TryResolveType("System.String", out var clrStr))
        Assert.True(resolver.TryResolveType("System.Guid", out var clrGuid))
        Assert.True(resolver.TryResolveType("System.Collections.Generic.IEnumerable`1", out var clrEnumDef))

        let clrIntSzArr = clrInt.MakeArrayType()
        let clrIntNonVec = clrInt.MakeArrayType(1)
        let clrStrJagged = clrStr.MakeArrayType().MakeArrayType()
        let clrGuidSzArr = clrGuid.MakeArrayType()

        let refEnumSzArr = ImportedTypeSymbol.GetConstructed(
            clrEnumDef.MakeGenericType(clrIntSzArr),
            clrEnumDef,
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.FromClrTypeWithoutNullability(clrIntSzArr, NullabilityFreeReason.TypeStructure)
            )
        )
        let refEnumNonVec = ImportedTypeSymbol.GetConstructed(
            clrEnumDef.MakeGenericType(clrIntNonVec),
            clrEnumDef,
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.FromClrTypeWithoutNullability(clrIntNonVec, NullabilityFreeReason.TypeStructure)
            )
        )
        let refEnumJagged = ImportedTypeSymbol.GetConstructed(
            clrEnumDef.MakeGenericType(clrStrJagged),
            clrEnumDef,
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.FromClrTypeWithoutNullability(clrStrJagged, NullabilityFreeReason.TypeStructure)
            )
        )
        let refEnumGuidArr = ImportedTypeSymbol.GetConstructed(
            clrEnumDef.MakeGenericType(clrGuidSzArr),
            clrEnumDef,
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.FromClrTypeWithoutNullability(clrGuidSzArr, NullabilityFreeReason.TypeStructure)
            )
        )

        let enumSzArr = set.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](set.GetArray(TypeSymbol.Int32)))
        Assert.Equal(
            ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", refEnumSzArr),
            ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", enumSzArr)
        )
        Assert.Equal(
            "System.Collections.Generic.IEnumerable`1[System.Int32[]].GetEnumerator",
            ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", enumSzArr)
        )

        let enumNonVec = set.GetConstructed(
            enumDef,
            ImmutableArray.Create[TypeSymbol](set.GetNonVectorArray(TypeSymbol.Int32))
        )
        Assert.Equal(
            ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", refEnumNonVec),
            ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", enumNonVec)
        )
        Assert.Equal(
            "System.Collections.Generic.IEnumerable`1[System.Int32[*]].GetEnumerator",
            ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", enumNonVec)
        )

        let enumJagged = set.GetConstructed(
            enumDef,
            ImmutableArray.Create[TypeSymbol](set.GetArray(set.GetArray(TypeSymbol.String)))
        )
        Assert.Equal(
            ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", refEnumJagged),
            ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", enumJagged)
        )

        let guidSym = set.GetTypeSymbol(set.TryResolveName("System.Guid")!!)!!
        let enumGuidArr = set.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](set.GetArray(guidSym)))
        Assert.Equal(
            ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", refEnumGuidArr),
            ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", enumGuidArr)
        )

        // ValueTuple<int, string> formats as `(int32, string)` matching TupleTypeSymbol.
        let vt2Def = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.ValueTuple2))!!
        let vt2 = set.GetConstructed(vt2Def, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String))
        let enumVt2 = set.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](vt2))
        let refEnumTuple = ImportedTypeSymbol.GetConstructed(
            typeof(IEnumerable[(int32, string)]),
            typeof(IEnumerable[_]),
            ImmutableArray.Create[TypeSymbol](
                TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String))
            )
        )
        Assert.Equal(
            ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", refEnumTuple),
            ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", enumVt2)
        )

        // Nested & escaped interface name from synthetic PE.
        let pe = BuildSyntheticInterfaceHierarchyPe()
        let combined = BuildSetWithExtraImage(set, pe)
        let nestedIface = combined.GetTypeSymbol(
            combined.TryResolveNameInAssembly("IfaceLib5144", "I5144.Host`1+INested\\,Iface`1")!!
        )!!
        let constructedNested = combined.GetConstructed(
            nestedIface,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String)
        )
        Assert.Equal(
            "I5144.Host`1+INested\\,Iface`1[int32, string].Run",
            ExplicitInterfaceMetadataNaming.GetMetadataName("Run", constructedNested)
        )
    }

    // -------------------------------------------------------------------------
    // 7. Differential CompareFixture on synthetic PE with attributes, enums, and interfaces
    // -------------------------------------------------------------------------

    @Fact
    func CompareFixture_SyntheticAttributesEnumsAndInterfaces_ZeroDisagreements() {
        let enumAttrPe = BuildSyntheticEnumAndAttrPe()
        let ifacePe = BuildSyntheticInterfaceHierarchyPe()
        let tempDir = Path.Combine(AppContext.BaseDirectory, "Issue5144EmitCustomAttr_" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(tempDir)
        try {
            let enumAttrPath = Path.Combine(tempDir, "EnumAttrLib5144.dll")
            let ifacePath = Path.Combine(tempDir, "IfaceLib5144.dll")
            File.WriteAllBytes(enumAttrPath, enumAttrPe)
            File.WriteAllBytes(ifacePath, ifacePe)
            using let mode = MetadataModel.Override(MetadataModelMode.Compare)
            using let resolver = ReferenceResolver.WithReferences([]string{enumAttrPath, ifacePath})
            let disagreements = MetadataSymbolEmitComparison.CompareFixture(resolver, resolver.ImageSet)
            Assert.Empty(disagreements)
        } finally {
            if Directory.Exists(tempDir) {
                Directory.Delete(tempDir, recursive: true)
            }
        }
    }

    // -------------------------------------------------------------------------
    // 8. PR #6481 review-finding regressions (Findings 1–5)
    // -------------------------------------------------------------------------

    @Fact
    func CustomAttr_BoxedSignedUnsignedPrimitiveArrays_EmitExactElementTagsAndValues() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let (encoder, _, _) = CreateAttrEncoder(set)

        // CLR array assignability treats uint32[] as int32[] (and same for sbyte/byte,
        // short/ushort, long/ulong); exact runtime array typing must keep each pair distinct.
        Assert.Equal("1D0401000000FF", FixedArgHex(encoder, TypeSymbol.Object, []int8{int8(-1)}))
        Assert.Equal("1D0501000000FF", FixedArgHex(encoder, TypeSymbol.Object, []uint8{uint8(0xFF)}))
        Assert.Equal("1D0601000000FEFF", FixedArgHex(encoder, TypeSymbol.Object, []int16{int16(-2)}))
        Assert.Equal("1D0701000000FFFF", FixedArgHex(encoder, TypeSymbol.Object, []uint16{uint16(0xFFFF)}))
        Assert.Equal("1D0801000000FDFFFFFF", FixedArgHex(encoder, TypeSymbol.Object, []int32{-3}))
        Assert.Equal("1D0901000000FFFFFFFF", FixedArgHex(encoder, TypeSymbol.Object, []uint32{0xFFFFFFFFu}))
        Assert.Equal("1D090100000001000000", FixedArgHex(encoder, TypeSymbol.Object, []uint32{1u}))
        Assert.Equal("1D0A01000000FCFFFFFFFFFFFFFF", FixedArgHex(encoder, TypeSymbol.Object, []int64{int64(-4)}))
        Assert.Equal(
            "1D0B01000000FFFFFFFFFFFFFFFF",
            FixedArgHex(encoder, TypeSymbol.Object, []uint64{uint64(0xFFFFFFFFFFFFFFFFul)})
        )
        Assert.Equal("1D020100000001", FixedArgHex(encoder, TypeSymbol.Object, []bool{true}))
        Assert.Equal("1D03010000004100", FixedArgHex(encoder, TypeSymbol.Object, []char{'A'}))
        Assert.Equal("1D0C010000000000C03F", FixedArgHex(encoder, TypeSymbol.Object, []float32{float32(1.5)}))
        Assert.Equal("1D0D01000000000000000000F83F", FixedArgHex(encoder, TypeSymbol.Object, []float64{1.5}))
    }

    @Fact
    func CustomAttr_BoxedTypeAndTypeSymbolArrays_EmitTypeArrayTagNotObjectArray() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let (encoder, _, _) = CreateAttrEncoder(set)

        let typeArrayExpected = BlobBuilder()
        typeArrayExpected.WriteByte(0x1D)
        typeArrayExpected.WriteByte(0x50)
        typeArrayExpected.WriteInt32(1)
        typeArrayExpected.WriteSerializedString(typeof(int32).AssemblyQualifiedName)
        Assert.Equal(
            Convert.ToHexString(typeArrayExpected.ToArray()),
            FixedArgHex(encoder, TypeSymbol.Object, []Type{typeof(int32)})
        )

        let typeSymArrayExpected = BlobBuilder()
        typeSymArrayExpected.WriteByte(0x1D)
        typeSymArrayExpected.WriteByte(0x50)
        typeSymArrayExpected.WriteInt32(1)
        typeSymArrayExpected.WriteSerializedString(typeof(int32).AssemblyQualifiedName)
        Assert.Equal(
            Convert.ToHexString(typeSymArrayExpected.ToArray()),
            FixedArgHex(encoder, TypeSymbol.Object, []TypeSymbol{TypeSymbol.Int32})
        )

        // Concrete TypeSymbol subclass array (`[]MetadataTypeSymbol`) must also encode as Type[] (`1D50`),
        // not fail exact-element checks or fall back to object[].
        let mdInt = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Int32))!!
        let mdTypeArrayExpected = BlobBuilder()
        mdTypeArrayExpected.WriteByte(0x1D)
        mdTypeArrayExpected.WriteByte(0x50)
        mdTypeArrayExpected.WriteInt32(1)
        mdTypeArrayExpected.WriteSerializedString(encoder.GetSerializedTypeName(mdInt))
        Assert.Equal(
            Convert.ToHexString(mdTypeArrayExpected.ToArray()),
            FixedArgHex(encoder, TypeSymbol.Object, []MetadataTypeSymbol{mdInt})
        )

        // String[] must keep 1D0E and genuine object[] must keep 1D51.
        Assert.Equal("1D0E010000000178", FixedArgHex(encoder, TypeSymbol.Object, []string{"x"}))
        Assert.Equal("1D51010000000807000000", FixedArgHex(encoder, TypeSymbol.Object, []object{7}))
    }

    @Fact
    func CustomAttr_BoxedRuntimeEnum_ResolvesByDeclaringAssemblyAndMapsCoreLib() {
        let peA = BuildSingleEnumPe("EnumShadowA5144", "Dup5144", "SharedEnum", (e SignatureTypeEncoder) -> e.Byte())
        let peB = BuildSingleEnumPe("EnumShadowB5144", "Dup5144", "SharedEnum", (e SignatureTypeEncoder) -> e.Int64())

        using let resolver = DefaultHandleResolver()
        let baseSet = resolver.ImageSet!!
        let builder = ImmutableArray.CreateBuilder[ReferenceImage](baseSet.Modules.Length + 2)
        for m in baseSet.Modules {
            builder.Add(ReferenceImage(m.Image, m.Path, m.IsSearched))
        }
        // Searched order places EnumShadowA5144 BEFORE EnumShadowB5144 so a name-only lookup would pick A.
        builder.Add(ReferenceImage(peA, nil, true))
        builder.Add(ReferenceImage(peB, nil, true))
        let set = ReferenceImageSet(builder.MoveToImmutable())
        let (encoder, _, _) = CreateAttrEncoder(set)

        // Load EnumShadowB5144 into a collectible ALC to obtain a live runtime enum value & array from B.
        let alc = AssemblyLoadContext("Issue5144DupEnumAlc", isCollectible: true)
        try {
            using let stream = MemoryStream(peB)
            let loadedAsm = alc.LoadFromStream(stream)
            let runtimeEnumB = loadedAsm.GetType("Dup5144.SharedEnum")!!
            let enumValB = Enum.ToObject(runtimeEnumB, int64(0x0807060504030201))
            let enumSymB = set.GetTypeSymbol(set.TryResolveNameInAssembly("EnumShadowB5144", "Dup5144.SharedEnum")!!)!!

            let expectedScalar = BlobBuilder()
            expectedScalar.WriteByte(0x55)
            expectedScalar.WriteSerializedString(encoder.GetSerializedTypeName(enumSymB))
            expectedScalar.WriteInt64(int64(0x0807060504030201))
            Assert.Equal(
                Convert.ToHexString(expectedScalar.ToArray()),
                FixedArgHex(encoder, TypeSymbol.Object, enumValB)
            )

            let enumArrB = Array.CreateInstance(runtimeEnumB, 1)
            enumArrB.SetValue(enumValB, 0)
            let expectedArr = BlobBuilder()
            expectedArr.WriteByte(0x1D)
            expectedArr.WriteByte(0x55)
            expectedArr.WriteSerializedString(encoder.GetSerializedTypeName(enumSymB))
            expectedArr.WriteInt32(1)
            expectedArr.WriteInt64(int64(0x0807060504030201))
            Assert.Equal(Convert.ToHexString(expectedArr.ToArray()), FixedArgHex(encoder, TypeSymbol.Object, enumArrB))
        } finally {
            alc.Unload()
        }

        // Host core-library enum (System.AttributeTargets from System.Private.CoreLib) maps onto
        // the target reference set's core library (System.Runtime).
        let targetAttrTargets = set.GetTypeSymbol(set.TryResolveName("System.AttributeTargets")!!)!!
        let expectedCoreEnum = BlobBuilder()
        expectedCoreEnum.WriteByte(0x55)
        expectedCoreEnum.WriteSerializedString(encoder.GetSerializedTypeName(targetAttrTargets))
        expectedCoreEnum.WriteInt32(int32(AttributeTargets.Class))
        Assert.Equal(
            Convert.ToHexString(expectedCoreEnum.ToArray()),
            FixedArgHex(encoder, TypeSymbol.Object, AttributeTargets.Class)
        )
    }

    @Fact
    func CustomAttr_GenericImportedAttributeOverSourceEnum_SubstitutesArrayCtorAndNamedMembersWithImportContext() {
        let pe = BuildGenericArrayAttributePe()
        using let resolver = DefaultHandleResolver()
        let set = BuildSetWithExtraImage(resolver.ImageSet!!, pe)

        let srcTree = SyntaxTree.Parse(SourceText.From("package DemoPkg\nenum SourceKind { A = 1, B = 2 }\n"))
        using let srcComp = Compilation(resolver, ownsReferences: false, srcTree)
        let sourceEnum = srcComp.GlobalScope.Enums.Single((e EnumSymbol) -> e.Name == "SourceKind")
        let importCtx = CompilationImportContext(set, "DemoApp")

        let mb = MetadataBuilder()
        let rows = MetadataRowInterner(mb)
        let cache = MetadataTokenCache()
        let emitter = MetadataSymbolEmitter(mb, rows, cache, set, legacyModifierParity: true)
        let enumRef = emitter.GetTypeReference(set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Enum))!!)
        let sourceEnumDef = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Sealed,
            mb.GetOrAddString("DemoPkg"),
            mb.GetOrAddString("SourceKind"),
            enumRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        cache.EnumTypeDefs[sourceEnum] = sourceEnumDef

        // Passing importCtx (or even relying on MetadataCustomAttributeEncoder's own compilation context)
        // must substitute T[] -> SourceKind[] cleanly without hitting ReferenceImageSet's consumer-independence guard.
        let encoder = MetadataCustomAttributeEncoder(
            mb,
            rows,
            emitter,
            "DemoApp",
            legacyParity: true,
            importContext: importCtx
        )
        let genericAttrDef = set.GetTypeSymbol(
            set.TryResolveNameInAssembly("GenAttrLib5144", "G5144.GenericArrayAttr`1")!!
        )!!
        let constructedAttr = importCtx.GetConstructed(genericAttrDef, ImmutableArray.Create[TypeSymbol](sourceEnum))
        let ctor = genericAttrDef.Constructors[0]

        // Constructor MemberRef and EmitCustomAttribute with T[] fixed arg over SourceKind.
        let ctorRef = encoder.GetAttributeConstructorReference(ctor, constructedAttr)
        Assert.False(ctorRef.IsNil)
        let attrHandle = encoder.EmitCustomAttribute(
            EntityHandle.AssemblyDefinition,
            ctor,
            constructedAttr,
            []object? {[]int32{1, 2}}
        )
        Assert.False(attrHandle.IsNil)
        Assert.Equal(HandleKind.TypeReference, ReadMemberRefParentKind(mb, ctorRef))

        // Faithful mode emits a TypeSpec parent on constructed generic attribute constructors.
        let faithfulMb = MetadataBuilder()
        let faithfulRows = MetadataRowInterner(faithfulMb)
        let faithfulCache = MetadataTokenCache()
        let faithfulEmitter = MetadataSymbolEmitter(
            faithfulMb,
            faithfulRows,
            faithfulCache,
            set,
            legacyModifierParity: true
        )
        let faithfulEnumRef = faithfulEmitter.GetTypeReference(set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Enum))!!)
        faithfulCache.EnumTypeDefs[sourceEnum] = faithfulMb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Sealed,
            faithfulMb.GetOrAddString("DemoPkg"),
            faithfulMb.GetOrAddString("SourceKind"),
            faithfulEnumRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let faithfulEncoder = MetadataCustomAttributeEncoder(
            faithfulMb,
            faithfulRows,
            faithfulEmitter,
            "DemoApp",
            legacyParity: false,
            importContext: importCtx
        )
        let faithfulCtorRef = faithfulEncoder.GetAttributeConstructorReference(ctor, constructedAttr)
        Assert.False(faithfulCtorRef.IsNil)
        Assert.Equal(HandleKind.TypeSpecification, ReadMemberRefParentKind(faithfulMb, faithfulCtorRef))

        // Named field & property lookup + encoding over T[] = SourceKind[].
        Assert.True(
            encoder.TryResolveImportedNamedMember(
                constructedAttr,
                "ItemsField",
                out var resolvedFieldType,
                out var fieldIsProp,
                out var fieldMetaName
            )
        )
        Assert.False(fieldIsProp)
        Assert.Equal("ItemsField", fieldMetaName)
        Assert.True(
            resolvedFieldType is MetadataArrayTypeSymbol arrF && arrF.IsVector && object.ReferenceEquals(
                arrF.ElementType,
                sourceEnum
            )
        )

        Assert.True(
            encoder.TryResolveImportedNamedMember(
                constructedAttr,
                "ItemsProp",
                out var resolvedPropType,
                out var propIsProp,
                out var propMetaName
            )
        )
        Assert.True(propIsProp)
        Assert.Equal("ItemsProp", propMetaName)
        Assert.True(
            resolvedPropType is MetadataArrayTypeSymbol arrP && arrP.IsVector && object.ReferenceEquals(
                arrP.ElementType,
                sourceEnum
            )
        )

        let fieldBlob = BlobBuilder()
        encoder.WriteNamedFieldArg(
            fieldBlob,
            genericAttrDef.GetFields("ItemsField")[0],
            []int32{1},
            ImmutableArray.Create[TypeSymbol](sourceEnum)
        )
        let propBlob = BlobBuilder()
        encoder.WriteNamedPropertyArg(
            propBlob,
            genericAttrDef.GetProperties("ItemsProp")[0],
            []int32{2},
            ImmutableArray.Create[TypeSymbol](sourceEnum)
        )
        let expectedField = BlobBuilder()
        expectedField.WriteByte(0x53)
        expectedField.WriteByte(0x1D)
        expectedField.WriteByte(0x55)
        expectedField.WriteSerializedString("DemoPkg.SourceKind, DemoApp")
        expectedField.WriteSerializedString("ItemsField")
        expectedField.WriteInt32(1)
        expectedField.WriteInt32(1)
        Assert.Equal(Convert.ToHexString(expectedField.ToArray()), Convert.ToHexString(fieldBlob.ToArray()))

        let expectedProp = BlobBuilder()
        expectedProp.WriteByte(0x54)
        expectedProp.WriteByte(0x1D)
        expectedProp.WriteByte(0x55)
        expectedProp.WriteSerializedString("DemoPkg.SourceKind, DemoApp")
        expectedProp.WriteSerializedString("ItemsProp")
        expectedProp.WriteInt32(1)
        expectedProp.WriteInt32(2)
        Assert.Equal(Convert.ToHexString(expectedProp.ToArray()), Convert.ToHexString(propBlob.ToArray()))
    }

    @Fact
    func CompareUserTokenResolver_MismatchedTypeSpecBlobWithIdenticalHandle_IsDetected() {
        let sameSpecHandle = EntityHandle(MetadataTokens.TypeSpecificationHandle(1))
        let szArrayBlob = []uint8{uint8(0x1D), uint8(0x12), uint8(0x05)}
        let nonVectorArrayBlob = []uint8{uint8(0x14), uint8(0x12), uint8(0x05), uint8(0x01), uint8(0x00), uint8(0x00)}

        // Identical TypeSpec handle + identical signature bytes -> equal.
        Assert.True(
            MetadataSymbolEmitComparison.TokenHandlesAndBlobsEqual(
                sameSpecHandle,
                szArrayBlob,
                sameSpecHandle,
                []uint8{uint8(0x1D), uint8(0x12), uint8(0x05)}
            )
        )
        // Identical TypeSpec#1 row number with different signature bytes (SZARRAY vs non-vector ARRAY) -> MUST fail!
        Assert.False(
            MetadataSymbolEmitComparison.TokenHandlesAndBlobsEqual(
                sameSpecHandle,
                szArrayBlob,
                sameSpecHandle,
                nonVectorArrayBlob
            )
        )
        // Missing recorded blob for a TypeSpec handle -> MUST fail!
        Assert.False(
            MetadataSymbolEmitComparison.TokenHandlesAndBlobsEqual(sameSpecHandle, szArrayBlob, sameSpecHandle, nil)
        )
        // Non-TypeSpec handle (TypeRef#1) compares handle equality without requiring a TypeSpec blob.
        let typeRefHandle = EntityHandle(MetadataTokens.TypeReferenceHandle(1))
        Assert.True(MetadataSymbolEmitComparison.TokenHandlesAndBlobsEqual(typeRefHandle, nil, typeRefHandle, nil))
    }

    // -------------------------------------------------------------------------
    // 9. PR #6481 Round-2 legacy-parity regressions (Findings 1–5)
    // -------------------------------------------------------------------------

    @Fact
    func CustomAttr_ConstructedNestedEnumCtorParam_LegacyEmitsBareTypeRefAndFaithfulEmitsGenericInst() {
        let pe = BuildSyntheticEnumAndAttrPe()
        using let resolver = DefaultHandleResolver()
        let set = BuildSetWithExtraImage(resolver.ImageSet!!, pe)

        let nestedDef = set.GetTypeSymbol(
            set.TryResolveNameInAssembly("EnumAttrLib5144", "E5144.Outer`1+NestedUShortEnum")!!
        )!!
        let constructedNested = set.GetConstructed(nestedDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))

        // Legacy parity: VALUETYPE (0x11) + bare nested enum TypeRef (TypeRef#2 -> coded 0x09).
        let (legacyEncoder, _, _) = CreateAttrEncoder(set, legacyParity: true)
        let legacySig = BlobBuilder()
        legacyEncoder.EncodeAttributeConstructorSignature(
            legacySig,
            ImmutableArray.Create[TypeSymbol](constructedNested)
        )
        // 20 (HASTHIS) 01 (1 param) 01 (VOID) 11 (VALUETYPE) 09 (TypeRef#2 = Outer`1+NestedUShortEnum)
        Assert.Equal("2001011109", Convert.ToHexString(legacySig.ToArray()))

        // Faithful mode: GENERICINST (0x15) VALUETYPE (0x11) TypeRef#2 (0x09) arity=1 (0x01) I4 (0x08).
        let (faithfulEncoder, _, _) = CreateAttrEncoder(set, legacyParity: false)
        let faithfulSig = BlobBuilder()
        faithfulEncoder.EncodeAttributeConstructorSignature(
            faithfulSig,
            ImmutableArray.Create[TypeSymbol](constructedNested)
        )
        Assert.Equal("2001011511090108", Convert.ToHexString(faithfulSig.ToArray()))
    }

    @Fact
    func CustomAttr_BoxedRuntimeConstructedNestedEnumScalarAndArray_ResolveAndEncodeExactBlobs() {
        let pe = BuildSyntheticEnumAndAttrPe()
        using let resolver = DefaultHandleResolver()
        let set = BuildSetWithExtraImage(resolver.ImageSet!!, pe)
        let (encoder, _, _) = CreateAttrEncoder(set)

        let nestedDef = set.GetTypeSymbol(
            set.TryResolveNameInAssembly("EnumAttrLib5144", "E5144.Outer`1+NestedUShortEnum")!!
        )!!
        let expectedSymbol = set.GetConstructed(
            nestedDef,
            ImmutableArray.Create[TypeSymbol](set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Int32))!!)
        )
        let expectedAqn = encoder.GetSerializedTypeName(expectedSymbol)

        let alc = AssemblyLoadContext("Issue5144NestedEnumAlc", isCollectible: true)
        try {
            using let stream = MemoryStream(pe)
            let loadedAsm = alc.LoadFromStream(stream)
            let openNested = loadedAsm.GetType("E5144.Outer`1+NestedUShortEnum")!!
            let closedNested = openNested.MakeGenericType(typeof(int32))
            let enumVal = Enum.ToObject(closedNested, uint16(0x1234))

            let expectedScalar = BlobBuilder()
            expectedScalar.WriteByte(0x55)
            expectedScalar.WriteSerializedString(expectedAqn)
            expectedScalar.WriteUInt16(uint16(0x1234))
            Assert.Equal(
                Convert.ToHexString(expectedScalar.ToArray()),
                FixedArgHex(encoder, TypeSymbol.Object, enumVal)
            )

            let enumArr = Array.CreateInstance(closedNested, 1)
            enumArr.SetValue(enumVal, 0)
            let expectedArr = BlobBuilder()
            expectedArr.WriteByte(0x1D)
            expectedArr.WriteByte(0x55)
            expectedArr.WriteSerializedString(expectedAqn)
            expectedArr.WriteInt32(1)
            expectedArr.WriteUInt16(uint16(0x1234))
            Assert.Equal(Convert.ToHexString(expectedArr.ToArray()), FixedArgHex(encoder, TypeSymbol.Object, enumArr))
        } finally {
            alc.Unload()
        }
    }

    @Fact
    func CustomAttr_DerivedGetOnlyPropertyHidesBaseWritableProperty_IsNotResolvedAsWritable() {
        let pe = BuildDerivedHidingAttributePe()
        using let resolver = DefaultHandleResolver()
        let set = BuildSetWithExtraImage(resolver.ImageSet!!, pe)
        let (encoder, _, _) = CreateAttrEncoder(set)

        let baseAttr = set.GetTypeSymbol(set.TryResolveNameInAssembly("HideAttrLib5144", "H5144.BaseAttribute")!!)!!
        let derivedAttr = set.GetTypeSymbol(
            set.TryResolveNameInAssembly("HideAttrLib5144", "H5144.DerivedAttribute")!!
        )!!

        // On BaseAttribute, both X and Y are public writable properties.
        Assert.True(encoder.TryResolveImportedNamedMember(baseAttr, "X", out var baseXType, out var baseXProp, out _))
        Assert.True(baseXProp)
        Assert.Same(TypeSymbol.Int32, baseXType)

        // On DerivedAttribute, get-only `public int X { get; }` hides BaseAttribute's writable X.
        Assert.False(encoder.TryResolveImportedNamedMember(derivedAttr, "X", out _, out _, out _))
        // On DerivedAttribute, get-only `public string Z { get; }` has a different type and does NOT
        // hide BaseAttribute's writable `public int Z { get; set; }` (matching reflection GetMembers).
        Assert.True(
            encoder.TryResolveImportedNamedMember(derivedAttr, "Z", out var derivedZType, out var derivedZProp, out _)
        )
        Assert.True(derivedZProp)
        Assert.Same(TypeSymbol.Int32, derivedZType)
        // Unhidden inherited writable property Y remains resolvable.
        Assert.True(
            encoder.TryResolveImportedNamedMember(derivedAttr, "Y", out var derivedYType, out var derivedYProp, out _)
        )
        Assert.True(derivedYProp)
        Assert.Same(TypeSymbol.String, derivedYType)
        // Derived `public readonly int F` does NOT hide BaseAttribute's writable `public int F`
        // (matching CLR reflection Type.GetMembers, which retains inherited fields by name).
        Assert.True(
            encoder.TryResolveImportedNamedMember(derivedAttr, "F", out var derivedFType, out var derivedFProp, out _)
        )
        Assert.False(derivedFProp)
        Assert.Same(TypeSymbol.Int32, derivedFType)
        // Derived writable field `public int P` does NOT override BaseAttribute's writable property
        // `public string P { get; set; }` because reflection Type.GetMembers returns properties
        // across the hierarchy BEFORE fields across the hierarchy.
        Assert.True(
            encoder.TryResolveImportedNamedMember(derivedAttr, "P", out var derivedPType, out var derivedPProp, out _)
        )
        Assert.True(derivedPProp)
        Assert.Same(TypeSymbol.String, derivedPType)
    }

    @Fact
    func CustomAttr_RankOneNonVectorArray_AcceptedAsSzArrayInLegacyParityAndRejectedInFaithfulMode() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let (legacyEncoder, _, _) = CreateAttrEncoder(set, legacyParity: true)
        let (faithfulEncoder, _, _) = CreateAttrEncoder(set, legacyParity: false)

        let nonVecInt = set.GetNonVectorArray(TypeSymbol.Int32)

        // Legacy parity matches reflection `t.IsArray && t.GetArrayRank() == 1` -> encodes as SZARRAY.
        Assert.True(legacyEncoder.IsValidAttributeMemberType(nonVecInt))
        let legacyCtorSig = BlobBuilder()
        legacyEncoder.EncodeAttributeConstructorSignature(legacyCtorSig, ImmutableArray.Create[TypeSymbol](nonVecInt))
        Assert.Equal("2001011D08", Convert.ToHexString(legacyCtorSig.ToArray()))
        Assert.Equal("1D08", TagHex(legacyEncoder, nonVecInt))
        Assert.Equal("020000000300000004000000", FixedArgHex(legacyEncoder, nonVecInt, []int32{3, 4}))

        // Raw boxed rank-1 nonzero-lower-bound array (`int[*]`): accepted in legacyParity, rejected in faithful mode.
        let boxedNonVec = Array.CreateInstance(typeof(int32), []int32{0}, []int32{1})
        Assert.False(boxedNonVec.GetType().IsSZArray)
        Assert.Equal("1D0800000000", FixedArgHex(legacyEncoder, TypeSymbol.Object, boxedNonVec))

        // Faithful mode rejects non-vector rank-1 arrays (only genuine SZARRAY vectors are valid in ECMA-335 II.23.3).
        Assert.False(faithfulEncoder.IsValidAttributeMemberType(nonVecInt))
        Assert.Throws[NotSupportedException](
            () -> {
                let b = BlobBuilder()
                faithfulEncoder.EncodeAttributeConstructorSignature(b, ImmutableArray.Create[TypeSymbol](nonVecInt))
            }
        )
        Assert.Throws[NotSupportedException](
            () -> {
                let b = BlobBuilder()
                faithfulEncoder.WriteFieldOrPropertyType(b, nonVecInt)
            }
        )
        Assert.Throws[NotSupportedException](
            () -> {
                let b = BlobBuilder()
                faithfulEncoder.WriteFixedArg(b, nonVecInt, []int32{3, 4})
            }
        )
        Assert.Throws[NotSupportedException](
            () -> {
                let b = BlobBuilder()
                faithfulEncoder.WriteFixedArg(b, TypeSymbol.Object, boxedNonVec)
            }
        )
    }

    // -------------------------------------------------------------------------
    // 10. PR #6481 Round-3 & Round-4 legacy-parity regressions
    // -------------------------------------------------------------------------

    @Fact
    func ClrInterfaceClosure_FixedArraysOfDifferentLengths_DeduplicateIdenticallyWithAndWithoutEmitter() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let importCtx = CompilationImportContext(set)
        let mb = MetadataBuilder()
        let emitter = MetadataSymbolEmitter(mb, MetadataRowInterner(mb), MetadataTokenCache(), set)

        let enumDef = set.GetTypeSymbol(set.TryResolveName("System.Collections.Generic.IEnumerable`1")!!)!!
        let fixed2 = ArrayTypeSymbol.Get(TypeSymbol.Int32, 2)
        let fixed3 = ArrayTypeSymbol.Get(TypeSymbol.Int32, 3)
        let iface2 = importCtx.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](fixed2))
        let iface3 = importCtx.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](fixed3))
        let declared = ImmutableArray.Create[TypeSymbol](iface2, iface3)

        // Both [2]int32 and [3]int32 emit as int32[], so IEnumerable<[2]int32> and IEnumerable<[3]int32>
        // must deduplicate to a single IEnumerable<int32[]> entry both with and without symbolEmitter.
        let withEmitter = ClrInterfaceClosure.BuildFromSymbols(set, declared, emitter, importCtx)
        let withoutEmitter = ClrInterfaceClosure.BuildFromSymbols(set, declared, nil, importCtx)

        Assert.Equal(2, withEmitter.SymbolEntries.Count)
        Assert.Equal(withEmitter.SymbolEntries.Count, withoutEmitter.SymbolEntries.Count)
        Assert.Same(iface2, withEmitter.SymbolEntries[0])
        Assert.Same(iface2, withoutEmitter.SymbolEntries[0])
        Assert.Equal(
            MetadataTypeKeys.Of(withEmitter.SymbolEntries[1]),
            MetadataTypeKeys.Of(withoutEmitter.SymbolEntries[1])
        )

        // FunctionTypeSymbol wrapping fixed arrays (`IEnumerable<func([2]int32)>` vs `IEnumerable<func([3]int32)>`)
        // must also project and deduplicate identically with and without symbolEmitter.
        let fn2 = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](fixed2), TypeSymbol.Void)
        let fn3 = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](fixed3), TypeSymbol.Void)
        let fnIface2 = importCtx.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](fn2))
        let fnIface3 = importCtx.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](fn3))
        let fnDeclared = ImmutableArray.Create[TypeSymbol](fnIface2, fnIface3)
        let fnWithEmitter = ClrInterfaceClosure.BuildFromSymbols(set, fnDeclared, emitter, importCtx)
        let fnWithoutEmitter = ClrInterfaceClosure.BuildFromSymbols(set, fnDeclared, nil, importCtx)
        Assert.Equal(2, fnWithEmitter.SymbolEntries.Count)
        Assert.Equal(fnWithEmitter.SymbolEntries.Count, fnWithoutEmitter.SymbolEntries.Count)
        Assert.Same(fnIface2, fnWithEmitter.SymbolEntries[0])
        Assert.Same(fnIface2, fnWithoutEmitter.SymbolEntries[0])

        // MetadataFunctionPointerTypeSymbol carrying CallConv* return modifiers (Cdecl+SuppressGCTransition
        // vs Stdcall+SuppressGCTransition) must stay distinct in both overloads while still deduplicating
        // matching conventions across [2]int32 vs [3]int32.
        let callConvCdecl = set.GetTypeSymbol(set.TryResolveName("System.Runtime.CompilerServices.CallConvCdecl")!!)!!
        let callConvStdcall = set.GetTypeSymbol(
            set.TryResolveName("System.Runtime.CompilerServices.CallConvStdcall")!!
        )!!
        let callConvSuppress = set.GetTypeSymbol(
            set.TryResolveName("System.Runtime.CompilerServices.CallConvSuppressGCTransition")!!
        )!!
        let unmanagedHeader = SignatureHeader(
            SignatureKind.Method,
            SignatureCallingConvention.Unmanaged,
            SignatureAttributes.None
        )
        let cdeclRet = MetadataModifiedTypeSymbol(
            TypeSymbol.Void,
            ImmutableArray.Create(
                MetadataCustomModifier(callConvCdecl, false),
                MetadataCustomModifier(callConvSuppress, false)
            ),
            set,
            isCompilationOwned: false
        )
        let stdcallRet = MetadataModifiedTypeSymbol(
            TypeSymbol.Void,
            ImmutableArray.Create(
                MetadataCustomModifier(callConvStdcall, false),
                MetadataCustomModifier(callConvSuppress, false)
            ),
            set,
            isCompilationOwned: false
        )
        let fpCdecl2 = MetadataFunctionPointerTypeSymbol(
            unmanagedHeader,
            1,
            cdeclRet,
            ImmutableArray.Create[TypeSymbol](fixed2),
            set,
            isCompilationOwned: true
        )
        let fpCdecl3 = MetadataFunctionPointerTypeSymbol(
            unmanagedHeader,
            1,
            cdeclRet,
            ImmutableArray.Create[TypeSymbol](fixed3),
            set,
            isCompilationOwned: true
        )
        let fpStdcall2 = MetadataFunctionPointerTypeSymbol(
            unmanagedHeader,
            1,
            stdcallRet,
            ImmutableArray.Create[TypeSymbol](fixed2),
            set,
            isCompilationOwned: true
        )
        let fpIfaceCdecl2 = importCtx.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](fpCdecl2))
        let fpIfaceCdecl3 = importCtx.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](fpCdecl3))
        let fpIfaceStdcall2 = importCtx.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](fpStdcall2))
        let fpDeclared = ImmutableArray.Create[TypeSymbol](fpIfaceCdecl2, fpIfaceCdecl3, fpIfaceStdcall2)
        let fpWithEmitter = ClrInterfaceClosure.BuildFromSymbols(set, fpDeclared, emitter, importCtx)
        let fpWithoutEmitter = ClrInterfaceClosure.BuildFromSymbols(set, fpDeclared, nil, importCtx)
        Assert.Equal(3, fpWithEmitter.SymbolEntries.Count)
        Assert.Equal(fpWithEmitter.SymbolEntries.Count, fpWithoutEmitter.SymbolEntries.Count)
        Assert.Same(fpIfaceCdecl2, fpWithEmitter.SymbolEntries[0])
        Assert.Same(fpIfaceCdecl2, fpWithoutEmitter.SymbolEntries[0])
        Assert.Same(fpIfaceStdcall2, fpWithEmitter.SymbolEntries[1])
        Assert.Same(fpIfaceStdcall2, fpWithoutEmitter.SymbolEntries[1])

        // Constructed source generic struct wrapping fixed arrays (`IEnumerable[Box[[2]int32]]` vs
        // `IEnumerable[Box[[3]int32]]`) must also deduplicate identically with and without symbolEmitter.
        let boxTree = SyntaxTree.Parse(SourceText.From("package DemoPkg\nstruct Box[T] { var V T }\n"))
        using let boxComp = Compilation(resolver, ownsReferences: false, boxTree)
        let boxDef = boxComp.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "Box")
        let box2 = StructSymbol.Construct(boxDef, ImmutableArray.Create[TypeSymbol](fixed2))
        let box3 = StructSymbol.Construct(boxDef, ImmutableArray.Create[TypeSymbol](fixed3))
        let boxIface2 = importCtx.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](box2))
        let boxIface3 = importCtx.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](box3))
        let boxDeclared = ImmutableArray.Create[TypeSymbol](boxIface2, boxIface3)
        let boxMb = MetadataBuilder()
        let boxCache = MetadataTokenCache()
        let boxEmitter = MetadataSymbolEmitter(boxMb, MetadataRowInterner(boxMb), boxCache, set)
        let vtRef = boxEmitter.GetTypeReference(set.GetTypeSymbol(set.WellKnown.Get(SpecialType.ValueType))!!)
        boxCache.StructTypeDefs[boxDef] = boxMb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Sealed,
            boxMb.GetOrAddString("DemoPkg"),
            boxMb.GetOrAddString("Box`1"),
            vtRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let boxWithEmitter = ClrInterfaceClosure.BuildFromSymbols(set, boxDeclared, boxEmitter, importCtx)
        let boxWithoutEmitter = ClrInterfaceClosure.BuildFromSymbols(set, boxDeclared, nil, importCtx)
        Assert.Equal(2, boxWithEmitter.SymbolEntries.Count)
        Assert.Equal(boxWithEmitter.SymbolEntries.Count, boxWithoutEmitter.SymbolEntries.Count)
        Assert.Same(boxIface2, boxWithEmitter.SymbolEntries[0])
        Assert.Same(boxIface2, boxWithoutEmitter.SymbolEntries[0])

        // Function-pointer array arguments differing ONLY by a non-calling-convention custom modifier
        // (`modopt(IsVolatile)` vs `modopt(IsConst)`) must stay distinct both with and without symbolEmitter
        // while matching modifiers still deduplicate across [2]int32 vs [3]int32.
        let isVolatile = set.GetTypeSymbol(set.TryResolveName("System.Runtime.CompilerServices.IsVolatile")!!)!!
        let isConst = set.GetTypeSymbol(set.TryResolveName("System.Runtime.CompilerServices.IsConst")!!)!!
        let defaultHeader = SignatureHeader(
            SignatureKind.Method,
            SignatureCallingConvention.Default,
            SignatureAttributes.None
        )
        let fpVol2 = MetadataFunctionPointerTypeSymbol(
            defaultHeader,
            1,
            TypeSymbol.Void,
            ImmutableArray.Create[TypeSymbol](
                MetadataModifiedTypeSymbol(
                    fixed2,
                    ImmutableArray.Create(MetadataCustomModifier(isVolatile, false)),
                    set,
                    isCompilationOwned: true
                )
            ),
            set,
            isCompilationOwned: true
        )
        let fpVol3 = MetadataFunctionPointerTypeSymbol(
            defaultHeader,
            1,
            TypeSymbol.Void,
            ImmutableArray.Create[TypeSymbol](
                MetadataModifiedTypeSymbol(
                    fixed3,
                    ImmutableArray.Create(MetadataCustomModifier(isVolatile, false)),
                    set,
                    isCompilationOwned: true
                )
            ),
            set,
            isCompilationOwned: true
        )
        let fpConst2 = MetadataFunctionPointerTypeSymbol(
            defaultHeader,
            1,
            TypeSymbol.Void,
            ImmutableArray.Create[TypeSymbol](
                MetadataModifiedTypeSymbol(
                    fixed2,
                    ImmutableArray.Create(MetadataCustomModifier(isConst, false)),
                    set,
                    isCompilationOwned: true
                )
            ),
            set,
            isCompilationOwned: true
        )
        let modIfaceVol2 = importCtx.GetConstructed(
            enumDef,
            ImmutableArray.Create[TypeSymbol](importCtx.GetArray(fpVol2))
        )
        let modIfaceVol3 = importCtx.GetConstructed(
            enumDef,
            ImmutableArray.Create[TypeSymbol](importCtx.GetArray(fpVol3))
        )
        let modIfaceConst2 = importCtx.GetConstructed(
            enumDef,
            ImmutableArray.Create[TypeSymbol](importCtx.GetArray(fpConst2))
        )
        let modDeclared = ImmutableArray.Create[TypeSymbol](modIfaceVol2, modIfaceVol3, modIfaceConst2)
        let modWithEmitter = ClrInterfaceClosure.BuildFromSymbols(set, modDeclared, emitter, importCtx)
        let modWithoutEmitter = ClrInterfaceClosure.BuildFromSymbols(set, modDeclared, nil, importCtx)
        Assert.Equal(3, modWithEmitter.SymbolEntries.Count)
        Assert.Equal(modWithEmitter.SymbolEntries.Count, modWithoutEmitter.SymbolEntries.Count)
        Assert.Same(modIfaceVol2, modWithEmitter.SymbolEntries[0])
        Assert.Same(modIfaceVol2, modWithoutEmitter.SymbolEntries[0])
        Assert.Same(modIfaceConst2, modWithEmitter.SymbolEntries[1])
        Assert.Same(modIfaceConst2, modWithoutEmitter.SymbolEntries[1])

        // Context-less BuildFromSymbols (`context == nil`) on `IList<SourceStruct>` must create one
        // effective CompilationImportContext and traverse `IList -> ICollection -> IEnumerable` without throwing.
        let iListDef = set.GetTypeSymbol(set.TryResolveName("System.Collections.Generic.IList`1")!!)!!
        let boxInt = StructSymbol.Construct(boxDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let iListBox = importCtx.GetConstructed(iListDef, ImmutableArray.Create[TypeSymbol](boxInt))
        let contextlessClosure = ClrInterfaceClosure.BuildFromSymbols(set, ImmutableArray.Create[TypeSymbol](iListBox))
        Assert.Equal(4, contextlessClosure.SymbolEntries.Count)
        Assert.Same(iListBox, contextlessClosure.SymbolEntries[0])

        // Source/source (`FunctionPointerTypeSymbol`) and source/metadata function-pointer pairs
        // differing by custom modifiers must also stay distinct without an emitter.
        let srcFpVol2 = FunctionPointerTypeSymbol.GetManaged(
            ImmutableArray.Create[TypeSymbol](
                MetadataModifiedTypeSymbol(
                    fixed2,
                    ImmutableArray.Create(MetadataCustomModifier(isVolatile, false)),
                    set,
                    isCompilationOwned: true
                )
            ),
            TypeSymbol.Void
        )
        let srcFpVol3 = FunctionPointerTypeSymbol.GetManaged(
            ImmutableArray.Create[TypeSymbol](
                MetadataModifiedTypeSymbol(
                    fixed3,
                    ImmutableArray.Create(MetadataCustomModifier(isVolatile, false)),
                    set,
                    isCompilationOwned: true
                )
            ),
            TypeSymbol.Void
        )
        let srcFpConst2 = FunctionPointerTypeSymbol.GetManaged(
            ImmutableArray.Create[TypeSymbol](
                MetadataModifiedTypeSymbol(
                    fixed2,
                    ImmutableArray.Create(MetadataCustomModifier(isConst, false)),
                    set,
                    isCompilationOwned: true
                )
            ),
            TypeSymbol.Void
        )
        let srcFpIfaceVol2 = importCtx.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](srcFpVol2))
        let srcFpIfaceVol3 = importCtx.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](srcFpVol3))
        let srcFpIfaceConst2 = importCtx.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](srcFpConst2))
        let srcFpDeclared = ImmutableArray.Create[TypeSymbol](srcFpIfaceVol2, srcFpIfaceVol3, srcFpIfaceConst2)
        let srcFpWithEmitter = ClrInterfaceClosure.BuildFromSymbols(set, srcFpDeclared, emitter, importCtx)
        let srcFpWithoutEmitter = ClrInterfaceClosure.BuildFromSymbols(set, srcFpDeclared, nil, importCtx)
        Assert.Equal(3, srcFpWithEmitter.SymbolEntries.Count)
        Assert.Equal(srcFpWithEmitter.SymbolEntries.Count, srcFpWithoutEmitter.SymbolEntries.Count)

        let srcFpPlain = FunctionPointerTypeSymbol.GetManaged(
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
            TypeSymbol.Void
        )
        let metaFpMod = MetadataFunctionPointerTypeSymbol(
            defaultHeader,
            1,
            TypeSymbol.Void,
            ImmutableArray.Create[TypeSymbol](
                MetadataModifiedTypeSymbol(
                    TypeSymbol.Int32,
                    ImmutableArray.Create(MetadataCustomModifier(isVolatile, false)),
                    set,
                    isCompilationOwned: false
                )
            ),
            set,
            isCompilationOwned: false
        )
        let mixedFpDeclared = ImmutableArray.Create[TypeSymbol](
            importCtx.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](srcFpPlain)),
            importCtx.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](metaFpMod))
        )
        let mixedFpWithEmitter = ClrInterfaceClosure.BuildFromSymbols(set, mixedFpDeclared, emitter, importCtx)
        let mixedFpWithoutEmitter = ClrInterfaceClosure.BuildFromSymbols(set, mixedFpDeclared, nil, importCtx)
        Assert.Equal(3, mixedFpWithEmitter.SymbolEntries.Count)
        Assert.Equal(mixedFpWithEmitter.SymbolEntries.Count, mixedFpWithoutEmitter.SymbolEntries.Count)

        // Nullable<V> whose underlying value type carries distinct custom modifiers (`Nullable<int modopt(IsVolatile)>`
        // vs `Nullable<int modopt(IsConst)>`) must stay distinct both with and without symbolEmitter.
        let nullableVol = NullableTypeSymbol.Get(
            MetadataModifiedTypeSymbol(
                TypeSymbol.Int32,
                ImmutableArray.Create(MetadataCustomModifier(isVolatile, false)),
                set,
                isCompilationOwned: false
            )
        )
        let nullableConst = NullableTypeSymbol.Get(
            MetadataModifiedTypeSymbol(
                TypeSymbol.Int32,
                ImmutableArray.Create(MetadataCustomModifier(isConst, false)),
                set,
                isCompilationOwned: false
            )
        )
        let nullModDeclared = ImmutableArray.Create[TypeSymbol](
            importCtx.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](nullableVol)),
            importCtx.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](nullableConst))
        )
        let nullModWithEmitter = ClrInterfaceClosure.BuildFromSymbols(set, nullModDeclared, emitter, importCtx)
        let nullModWithoutEmitter = ClrInterfaceClosure.BuildFromSymbols(set, nullModDeclared, nil, importCtx)
        Assert.Equal(3, nullModWithEmitter.SymbolEntries.Count)
        Assert.Equal(nullModWithEmitter.SymbolEntries.Count, nullModWithoutEmitter.SymbolEntries.Count)
    }

    @Fact
    func ExplicitInterfaceMetadataNaming_GenericArrayAndNullableValueTypeArrayArgs_MatchReflectionTargetCoreLib() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!

        Assert.True(resolver.TryResolveType("System.Int32", out var clrInt))
        Assert.True(resolver.TryResolveType("System.Nullable`1", out var clrNullableDef))
        Assert.True(resolver.TryResolveType("System.Collections.Generic.List`1", out var clrListDef))
        Assert.True(resolver.TryResolveType("System.Collections.Generic.IEnumerable`1", out var clrEnumDef))

        let clrListIntArr = clrListDef.MakeGenericType(clrInt).MakeArrayType()
        let clrListNullableIntArr = clrListDef.MakeGenericType(clrNullableDef.MakeGenericType(clrInt)).MakeArrayType()
        let clrNullableJaggedRect = clrNullableDef.MakeGenericType(clrInt).MakeArrayType().MakeArrayType(2)

        let refEnumListIntArr = ImportedTypeSymbol.GetConstructed(
            clrEnumDef.MakeGenericType(clrListIntArr),
            clrEnumDef,
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.FromClrTypeWithoutNullability(clrListIntArr, NullabilityFreeReason.TypeStructure)
            )
        )
        let refEnumListNullableIntArr = ImportedTypeSymbol.GetConstructed(
            clrEnumDef.MakeGenericType(clrListNullableIntArr),
            clrEnumDef,
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.FromClrTypeWithoutNullability(clrListNullableIntArr, NullabilityFreeReason.TypeStructure)
            )
        )
        let refEnumNullableJaggedRect = ImportedTypeSymbol.GetConstructed(
            clrEnumDef.MakeGenericType(clrNullableJaggedRect),
            clrEnumDef,
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.FromClrTypeWithoutNullability(clrNullableJaggedRect, NullabilityFreeReason.TypeStructure)
            )
        )

        let enumDef = set.GetTypeSymbol(set.TryResolveName("System.Collections.Generic.IEnumerable`1")!!)!!
        let listDef = set.GetTypeSymbol(set.TryResolveName("System.Collections.Generic.List`1")!!)!!

        let mdListIntArr = set.GetArray(
            set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        )
        let mdEnumListIntArr = set.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](mdListIntArr))
        let actListIntName = ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", mdEnumListIntArr)
        let expListIntName = ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", refEnumListIntArr)
        Assert.Equal(expListIntName, actListIntName)
        Assert.Contains("System.Runtime", actListIntName)
        Assert.DoesNotContain("System.Private.CoreLib", actListIntName)

        let mdListNullableIntArr = set.GetArray(
            set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(TypeSymbol.Int32)))
        )
        let mdEnumListNullableIntArr = set.GetConstructed(
            enumDef,
            ImmutableArray.Create[TypeSymbol](mdListNullableIntArr)
        )
        let actListNullableName = ExplicitInterfaceMetadataNaming.GetMetadataName(
            "GetEnumerator",
            mdEnumListNullableIntArr
        )
        let expListNullableName = ExplicitInterfaceMetadataNaming.GetMetadataName(
            "GetEnumerator",
            refEnumListNullableIntArr
        )
        Assert.Equal(expListNullableName, actListNullableName)
        Assert.Contains("System.Nullable`1[[System.Int32, System.Runtime", actListNullableName)

        // Rectangular array wrapping a vector of Nullable<int32> (`IEnumerable<int?[][,]>`) must
        // forward ownerSet through RectangularArrayTypeSymbol so inner Nullable<int32> uses System.Runtime.
        let mdNullableJaggedRect = RectangularArrayTypeSymbol.Get(
            set.GetArray(NullableTypeSymbol.Get(TypeSymbol.Int32)),
            2
        )
        let mdEnumNullableJaggedRect = set.GetConstructed(
            enumDef,
            ImmutableArray.Create[TypeSymbol](mdNullableJaggedRect)
        )
        let actRectName = ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", mdEnumNullableJaggedRect)
        let expRectName = ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", refEnumNullableJaggedRect)
        Assert.Equal(expRectName, actRectName)
        Assert.Contains("System.Nullable`1[[System.Int32, System.Runtime", actRectName)
        Assert.DoesNotContain("System.Private.CoreLib", actRectName)

        // Pure imported nested generic argument (`IEnumerable<List<int>>`) must format the inner
        // `List<int>` with CLR assembly-qualified `[[...]]` spelling, matching reflection.
        let clrListInt = clrListDef.MakeGenericType(clrInt)
        let refEnumNestedList = ImportedTypeSymbol.GetConstructed(
            clrEnumDef.MakeGenericType(clrListInt),
            clrEnumDef,
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.FromClrTypeWithoutNullability(clrListInt, NullabilityFreeReason.TypeStructure)
            )
        )
        let mdNestedList = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let mdEnumNestedList = set.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](mdNestedList))
        let actNestedListName = ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", mdEnumNestedList)
        let expNestedListName = ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", refEnumNestedList)
        Assert.Equal(expNestedListName, actNestedListName)
        Assert.Contains("System.Collections.Generic.List`1[[System.Int32, System.Runtime", actNestedListName)
        Assert.DoesNotContain("System.Private.CoreLib", actNestedListName)

        // Source-defined generic interface over a decoded `int?[]` (`ISource[int?[]]`) must recover
        // the target ReferenceImageSet from MetadataArrayTypeSymbol.OwnerImageSet (System.Runtime).
        let srcIfaceTree = SyntaxTree.Parse(SourceText.From("package DemoPkg\ninterface ISource[T] { func M() }\n"))
        using let srcIfaceComp = Compilation(resolver, ownsReferences: false, srcIfaceTree)
        let srcIfaceDef = srcIfaceComp.GlobalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "ISource")
        let mdNullableIntArr = set.GetArray(NullableTypeSymbol.Get(TypeSymbol.Int32))
        let clrNullableIntArr = clrNullableDef.MakeGenericType(clrInt).MakeArrayType()
        let srcIfaceMd = InterfaceSymbol.Construct(srcIfaceDef, ImmutableArray.Create[TypeSymbol](mdNullableIntArr))
        let srcIfaceRef = InterfaceSymbol.Construct(
            srcIfaceDef,
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.FromClrTypeWithoutNullability(clrNullableIntArr, NullabilityFreeReason.TypeStructure)
            )
        )
        let actSrcIfaceName = ExplicitInterfaceMetadataNaming.GetMetadataName("M", srcIfaceMd)
        let expSrcIfaceName = ExplicitInterfaceMetadataNaming.GetMetadataName("M", srcIfaceRef)
        Assert.Equal(expSrcIfaceName, actSrcIfaceName)
        Assert.Contains("System.Nullable`1[[System.Int32, System.Runtime", actSrcIfaceName)
        Assert.DoesNotContain("System.Private.CoreLib", actSrcIfaceName)

        // Source-written `System.Tuple[int32]` retains symbolic arguments in the legacy binder
        // (`Binder.gs:4655-4666`) even though its interned `ConstructedMetadataTypeSymbol` has
        // `IsCompilationOwned == false`. Provenance must distinguish source-written vs decoded
        // `IEnumerable[System.Tuple[int32]]` without splitting the shared interned symbol.
        let tupleSrcTree = SyntaxTree.Parse(
            SourceText.From(
                "package DemoPkg\nimport System\nimport System.Collections.Generic\nstruct Holder { var Seq IEnumerable[Tuple[int32]] }\n"
            )
        )
        using let tupleSrcComp = Compilation(resolver, ownsReferences: false, tupleSrcTree)
        let holderStruct = tupleSrcComp.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "Holder")
        let binderEnumTuple = holderStruct.Fields.Single((f FieldSymbol) -> f.Name == "Seq").Type

        Assert.True(resolver.TryResolveType("System.Tuple`1", out var clrTupleDef))
        let clrTupleInt = clrTupleDef.MakeGenericType(clrInt)
        let decodedRefEnumTuple = ImportedTypeSymbol.GetConstructed(
            clrEnumDef.MakeGenericType(clrTupleInt),
            clrEnumDef,
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.FromClrTypeWithoutNullability(clrTupleInt, NullabilityFreeReason.TypeStructure)
            )
        )
        let tupleDef = set.GetTypeSymbol(set.TryResolveName("System.Tuple`1")!!)!!
        let mdTupleInt = set.GetConstructed(tupleDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        Assert.False(mdTupleInt.IsCompilationOwned)
        let mdEnumTuple = set.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](mdTupleInt))

        // Symbolic source provenance matches legacy Binder (`System.Tuple`1[int32]`).
        let expSymbolicEnumTuple = ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", binderEnumTuple)
        let actSymbolicEnumTuple = ExplicitInterfaceMetadataNaming.GetMetadataName(
            "GetEnumerator",
            mdEnumTuple,
            hasSymbolicSourceProvenance: true
        )
        Assert.Equal(expSymbolicEnumTuple, actSymbolicEnumTuple)
        Assert.Contains("System.Tuple`1[int32]", actSymbolicEnumTuple)

        // Decoded metadata provenance on the exact same interned symbol matches reflection (`[[...]]`).
        let expDecodedEnumTuple = ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", decodedRefEnumTuple)
        let actDecodedEnumTuple = ExplicitInterfaceMetadataNaming.GetMetadataName(
            "GetEnumerator",
            mdEnumTuple,
            hasSymbolicSourceProvenance: false
        )
        Assert.Equal(expDecodedEnumTuple, actDecodedEnumTuple)
        Assert.Contains("System.Tuple`1[[System.Int32, System.Runtime", actDecodedEnumTuple)

        // Handle-backed value-type struct nullable (`System.DateTime?`, whose MetadataTypeSymbol has
        // ClrType == null) must preserve `System.Nullable`1[[System.DateTime, System.Runtime, ...]]`
        // in both `IEnumerable<DateTime?[]>` and `IEnumerable<List<DateTime?>>`, matching reflection.
        Assert.True(resolver.TryResolveType("System.DateTime", out var clrDateTime))
        let clrNullableDateTime = clrNullableDef.MakeGenericType(clrDateTime)
        let clrDateTimeNullArr = clrNullableDateTime.MakeArrayType()
        let clrListDateTimeNull = clrListDef.MakeGenericType(clrNullableDateTime)

        let refEnumDateTimeNullArr = ImportedTypeSymbol.GetConstructed(
            clrEnumDef.MakeGenericType(clrDateTimeNullArr),
            clrEnumDef,
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.FromClrTypeWithoutNullability(clrDateTimeNullArr, NullabilityFreeReason.TypeStructure)
            )
        )
        let refEnumListDateTimeNull = ImportedTypeSymbol.GetConstructed(
            clrEnumDef.MakeGenericType(clrListDateTimeNull),
            clrEnumDef,
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.FromClrTypeWithoutNullability(clrListDateTimeNull, NullabilityFreeReason.TypeStructure)
            )
        )

        let mdDateTime = set.GetTypeSymbol(set.TryResolveName("System.DateTime")!!)!!
        let mdDateTimeNull = NullableTypeSymbol.Get(mdDateTime)
        let mdEnumDateTimeNullArr = set.GetConstructed(
            enumDef,
            ImmutableArray.Create[TypeSymbol](set.GetArray(mdDateTimeNull))
        )
        let mdEnumListDateTimeNull = set.GetConstructed(
            enumDef,
            ImmutableArray.Create[TypeSymbol](
                set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](mdDateTimeNull))
            )
        )

        let actDateTimeNullArr = ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", mdEnumDateTimeNullArr)
        let expDateTimeNullArr = ExplicitInterfaceMetadataNaming.GetMetadataName(
            "GetEnumerator",
            refEnumDateTimeNullArr
        )
        Assert.Equal(expDateTimeNullArr, actDateTimeNullArr)
        Assert.Contains("System.Nullable`1[[System.DateTime, System.Runtime", actDateTimeNullArr)

        let actListDateTimeNull = ExplicitInterfaceMetadataNaming.GetMetadataName(
            "GetEnumerator",
            mdEnumListDateTimeNull
        )
        let expListDateTimeNull = ExplicitInterfaceMetadataNaming.GetMetadataName(
            "GetEnumerator",
            refEnumListDateTimeNull
        )
        Assert.Equal(expListDateTimeNull, actListDateTimeNull)
        Assert.Contains("System.Nullable`1[[System.DateTime, System.Runtime", actListDateTimeNull)
    }

    @Fact
    func ExplicitInterfaceMetadataNaming_ByRefFunctionPointerArrayArgs_MatchReflectionClrSlotSpelling() {
        let pe = BuildByRefFunctionPointerFieldPe()
        using let resolver = DefaultHandleResolver()
        let set = BuildSetWithExtraImage(resolver.ImageSet!!, pe)

        let holderDef = set.GetTypeSymbol(set.TryResolveNameInAssembly("FnPtrRefLib5144", "F5144.Holder")!!)!!
        let mdParamRefIface = holderDef.GetFields("ParamRefIface")[0].FieldType
        let mdReturnRefIface = holderDef.GetFields("ReturnRefIface")[0].FieldType

        let alc = AssemblyLoadContext("Issue5144ByRefFnPtrAlc", isCollectible: true)
        try {
            using let stream = MemoryStream(pe)
            let loadedAsm = alc.LoadFromStream(stream)
            let runtimeHolder = loadedAsm.GetType("F5144.Holder")!!
            let clrParamRefIface = runtimeHolder.GetField("ParamRefIface")!!.GetModifiedFieldType()
            let clrReturnRefIface = runtimeHolder.GetField("ReturnRefIface")!!.GetModifiedFieldType()

            let refParamSym = TypeSymbol.FromClrTypeWithoutNullability(
                clrParamRefIface,
                NullabilityFreeReason.TypeStructure
            )
            let refReturnSym = TypeSymbol.FromClrTypeWithoutNullability(
                clrReturnRefIface,
                NullabilityFreeReason.TypeStructure
            )

            let actParam = ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", mdParamRefIface)
            let expParam = ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", refParamSym)
            Assert.Equal(expParam, actParam)
            Assert.Contains("System.Int32&", actParam)

            let actReturn = ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", mdReturnRefIface)
            let expReturn = ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", refReturnSym)
            Assert.Equal(expReturn, actReturn)
            Assert.Contains("System.Int32&", actReturn)
        } finally {
            alc.Unload()
        }
    }

    @Fact
    func ExplicitInterfaceMetadataNaming_CompilationOwnedGenericSourceArrayArgs_StayDistinctAndMatchSlice() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let srcTree = SyntaxTree.Parse(SourceText.From("package DemoPkg\nstruct Local[T] { var V T }\n"))
        using let srcComp = Compilation(resolver, ownsReferences: false, srcTree)
        let localDef = srcComp.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "Local")
        let localInt = StructSymbol.Construct(localDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let localStr = StructSymbol.Construct(localDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let importCtx = CompilationImportContext(set, "DemoApp")

        let enumDef = set.GetTypeSymbol(set.TryResolveName("System.Collections.Generic.IEnumerable`1")!!)!!
        let mdIntIface = importCtx.GetConstructed(
            enumDef,
            ImmutableArray.Create[TypeSymbol](importCtx.GetArray(localInt))
        )
        let mdStrIface = importCtx.GetConstructed(
            enumDef,
            ImmutableArray.Create[TypeSymbol](importCtx.GetArray(localStr))
        )
        let sliceIntIface = importCtx.GetConstructed(
            enumDef,
            ImmutableArray.Create[TypeSymbol](SliceTypeSymbol.Get(localInt))
        )
        let sliceStrIface = importCtx.GetConstructed(
            enumDef,
            ImmutableArray.Create[TypeSymbol](SliceTypeSymbol.Get(localStr))
        )

        let actInt = ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", mdIntIface)
        let actStr = ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", mdStrIface)
        let expInt = ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", sliceIntIface)
        let expStr = ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", sliceStrIface)
        Assert.Equal(expInt, actInt)
        Assert.Equal(expStr, actStr)
        Assert.NotEqual(actInt, actStr)
        Assert.Contains("[]DemoPkg.Local[int32]", actInt)
        Assert.Contains("[]DemoPkg.Local[string]", actStr)
    }

    @Fact
    func CustomAttr_SerializedMixedDictionaryWithBuiltInInt32_MatchesLegacySerializerInLegacyParityAndTargetCoreLibInFaithfulMode() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!

        let srcTree = SyntaxTree.Parse(SourceText.From("package DemoPkg\nstruct Local { var X int32 }\n"))
        using let srcComp = Compilation(resolver, ownsReferences: false, srcTree)
        let localStruct = srcComp.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "Local")
        let importCtx = srcComp.GetImportContext()!!

        // Build a real legacy CustomAttributeEncoder over the same compilation & target ReferenceResolver.
        let emitCtx = EmitContext(srcComp.BoundProgram, resolver, "DemoApp", metadataOnly: false)
        let wellKnown = WellKnownReferences(
            emitCtx,
            (t Type) -> emitCtx.Metadata.AddTypeReference(
                default(EntityHandle),
                emitCtx.Metadata.GetOrAddString(t.Namespace ?? string.Empty),
                emitCtx.Metadata.GetOrAddString(t.Name)
            ),
            (_ MethodInfo) -> default(MemberReferenceHandle)
        )
        let legacySerializer = CustomAttributeEncoder(
            emitCtx,
            wellKnown,
            (t Type) -> emitCtx.Metadata.AddTypeReference(
                default(EntityHandle),
                emitCtx.Metadata.GetOrAddString(t.Namespace ?? string.Empty),
                emitCtx.Metadata.GetOrAddString(t.Name)
            )
        )

        let dictDef = set.GetTypeSymbol(set.TryResolveName("System.Collections.Generic.Dictionary`2")!!)!!
        let mapSymbol = MapTypeSymbol.Get(TypeSymbol.Int32, localStruct)
        let constructedDict = importCtx.GetConstructed(
            dictDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, localStruct)
        )

        let (legacyEncoder, _, _) = CreateAttrEncoder(set, compilationAssemblyName: "DemoApp", legacyParity: true)
        let (faithfulEncoder, _, _) = CreateAttrEncoder(set, compilationAssemblyName: "DemoApp", legacyParity: false)

        // Legacy parity matches CustomAttributeEncoder byte-for-byte (host corelib for TypeSymbol.Int32).
        let legacyExpectedMap = legacySerializer.GetSerializedTypeName(mapSymbol)
        Assert.Equal(legacyExpectedMap, legacyEncoder.GetSerializedTypeName(mapSymbol))
        Assert.Equal(legacyExpectedMap, legacyEncoder.GetSerializedTypeName(constructedDict))
        Assert.Contains("System.Private.CoreLib", legacyEncoder.GetSerializedTypeName(constructedDict))

        // Faithful mode resolves TypeSymbol.Int32 against the target reference set (System.Runtime).
        let faithfulMap = faithfulEncoder.GetSerializedTypeName(mapSymbol)
        Assert.Equal(faithfulMap, faithfulEncoder.GetSerializedTypeName(constructedDict))
        Assert.Contains("System.Int32, System.Runtime", faithfulMap)
        Assert.DoesNotContain("System.Private.CoreLib", faithfulMap)

        // Pure imported decoded List<int> (whose arg is decoded as TypeSymbol.Int32 on a
        // consumer-independent ConstructedMetadataTypeSymbol) must keep target System.Runtime
        // identity even under legacyParity: true, matching reflection List<int>.AssemblyQualifiedName.
        let listFieldPe = BuildDecodedListIntFieldPe()
        let combinedSet = BuildSetWithExtraImage(set, listFieldPe)
        let (combinedLegacyEncoder, _, _) = CreateAttrEncoder(
            combinedSet,
            compilationAssemblyName: "DemoApp",
            legacyParity: true
        )
        let listHolder = combinedSet.GetTypeSymbol(
            combinedSet.TryResolveNameInAssembly("ListFieldLib5144", "L5144.Holder")!!
        )!!
        let decodedListInt = listHolder.GetFields("IntList")[0].FieldType
        Assert.True(resolver.TryResolveType("System.Int32", out var clrInt))
        Assert.True(resolver.TryResolveType("System.Collections.Generic.List`1", out var clrListDef))
        let expectedDecodedListInt = clrListDef.MakeGenericType(clrInt).AssemblyQualifiedName!!
        let actualDecodedListInt = combinedLegacyEncoder.GetSerializedTypeName(decodedListInt)
        Assert.Equal(expectedDecodedListInt, actualDecodedListInt)
        Assert.Contains("System.Int32, System.Runtime", actualDecodedListInt)
        Assert.DoesNotContain("System.Private.CoreLib", actualDecodedListInt)

        // Source-written `System.Tuple[int32]` has `IsCompilationOwned == false` in the handle model
        // but retains symbolic arguments in the legacy binder (`Binder.gs:4655-4666`). With symbolic
        // source provenance under `legacyParity: true`, it matches legacy `CustomAttributeEncoder`
        // (host corelib for `TypeSymbol.Int32`), while decoded metadata provenance and faithful mode
        // both emit target `System.Runtime` on the exact same shared interned symbol.
        let tupleTree = SyntaxTree.Parse(
            SourceText.From("package DemoPkg\nimport System\nstruct TupleHolder { var Value Tuple[int32] }\n")
        )
        using let tupleComp = Compilation(resolver, ownsReferences: false, tupleTree)
        let tupleHolder = tupleComp.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "TupleHolder")
        let binderTupleInt = tupleHolder.Fields.Single((f FieldSymbol) -> f.Name == "Value").Type

        let tupleDef = set.GetTypeSymbol(set.TryResolveName("System.Tuple`1")!!)!!
        let mdTupleInt = set.GetConstructed(tupleDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        Assert.False(mdTupleInt.IsCompilationOwned)

        let expectedLegacySourceTuple = legacySerializer.GetSerializedTypeName(binderTupleInt)
        let actualLegacySourceTuple = legacyEncoder.GetSerializedTypeName(mdTupleInt, hasSymbolicSourceProvenance: true)
        Assert.Equal(expectedLegacySourceTuple, actualLegacySourceTuple)
        Assert.Contains("System.Private.CoreLib", actualLegacySourceTuple)

        Assert.True(resolver.TryResolveType("System.Tuple`1", out var clrTupleDef))
        let expectedTargetTuple = clrTupleDef.MakeGenericType(clrInt).AssemblyQualifiedName!!
        Assert.Equal(
            expectedTargetTuple,
            legacyEncoder.GetSerializedTypeName(mdTupleInt, hasSymbolicSourceProvenance: false)
        )
        Assert.Equal(
            expectedTargetTuple,
            faithfulEncoder.GetSerializedTypeName(mdTupleInt, hasSymbolicSourceProvenance: true)
        )
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private func DefaultHandleResolver() ReferenceResolver {
        using let mode = MetadataModel.Override(MetadataModelMode.Compare)
        return SampleReferences.CreateResolver()
    }

    private func CreateAttrEncoder(
        set ReferenceImageSet,
        compilationAssemblyName string = "Default",
        legacyParity bool = true
    )(Encoder MetadataCustomAttributeEncoder, Metadata MetadataBuilder, Emitter MetadataSymbolEmitter) {
        let mb = MetadataBuilder()
        let rows = MetadataRowInterner(mb)
        let cache = MetadataTokenCache()
        let emitter = MetadataSymbolEmitter(mb, rows, cache, set, legacyModifierParity: legacyParity)
        let encoder = MetadataCustomAttributeEncoder(mb, rows, emitter, compilationAssemblyName, legacyParity)
        return (encoder, mb, emitter)
    }

    private func TagHex(encoder MetadataCustomAttributeEncoder, type TypeSymbol) string -> Convert.ToHexString(
        TagBytes(encoder, type)
    )

    private func TagBytes(encoder MetadataCustomAttributeEncoder, type TypeSymbol) []uint8 {
        let bb = BlobBuilder()
        encoder.WriteFieldOrPropertyType(bb, type)
        return bb.ToArray()
    }

    private func FixedArgHex(encoder MetadataCustomAttributeEncoder, type TypeSymbol, value object?) string {
        let bb = BlobBuilder()
        encoder.WriteFixedArg(bb, type, value)
        return Convert.ToHexString(bb.ToArray())
    }

    private func BuildSetWithExtraImage(baseSet ReferenceImageSet, extraPe []uint8) ReferenceImageSet {
        let builder = ImmutableArray.CreateBuilder[ReferenceImage](baseSet.Modules.Length + 1)
        for m in baseSet.Modules {
            builder.Add(ReferenceImage(m.Image, m.Path, m.IsSearched))
        }
        builder.Add(ReferenceImage(extraPe, nil, true))
        return ReferenceImageSet(builder.MoveToImmutable())
    }

    private func BuildSyntheticEnumAndAttrPe() []uint8 -> BuildPeImageWithIdentity(
        "EnumAttrLib5144",
        Version(1, 0, 0, 0),
        string.Empty,
        ImmutableArray[uint8].Empty,
        (mb MetadataBuilder, coreLibRef EntityHandle, objRef EntityHandle) -> {
            let enumRef = mb.AddTypeReference(coreLibRef, mb.GetOrAddString("System"), mb.GetOrAddString("Enum"))
            let attrRef = mb.AddTypeReference(coreLibRef, mb.GetOrAddString("System"), mb.GetOrAddString("Attribute"))

            // 1. E5144.ByteEnum : byte
            let byteEnumField = mb.AddFieldDefinition(
                FieldAttributes.Public | FieldAttributes.SpecialName | FieldAttributes.RTSpecialName,
                mb.GetOrAddString("value__"),
                mb.GetOrAddBlob(BuildFieldSig((e SignatureTypeEncoder) -> e.Byte()))
            )
            let byteEnum = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Sealed,
                mb.GetOrAddString("E5144"),
                mb.GetOrAddString("ByteEnum"),
                enumRef,
                byteEnumField,
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = byteEnum

            // 2. E5144.LongEnum : long
            let longEnumField = mb.AddFieldDefinition(
                FieldAttributes.Public | FieldAttributes.SpecialName | FieldAttributes.RTSpecialName,
                mb.GetOrAddString("value__"),
                mb.GetOrAddBlob(BuildFieldSig((e SignatureTypeEncoder) -> e.Int64()))
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Sealed,
                mb.GetOrAddString("E5144"),
                mb.GetOrAddString("LongEnum"),
                enumRef,
                longEnumField,
                MetadataTokens.MethodDefinitionHandle(1)
            )

            // 3. E5144.Outer`1+NestedUShortEnum : ushort
            let outer = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("E5144"),
                mb.GetOrAddString("Outer`1"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(mb.GetRowCount(TableIndex.Field) + 1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            mb.AddGenericParameter(outer, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)

            let nestedField = mb.AddFieldDefinition(
                FieldAttributes.Public | FieldAttributes.SpecialName | FieldAttributes.RTSpecialName,
                mb.GetOrAddString("value__"),
                mb.GetOrAddBlob(BuildFieldSig((e SignatureTypeEncoder) -> e.UInt16()))
            )
            let nestedEnum = mb.AddTypeDefinition(
                TypeAttributes.NestedPublic | TypeAttributes.Sealed,
                default(StringHandle),
                mb.GetOrAddString("NestedUShortEnum"),
                enumRef,
                nestedField,
                MetadataTokens.MethodDefinitionHandle(1)
            )
            mb.AddGenericParameter(nestedEnum, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            mb.AddNestedType(nestedEnum, outer)

            // 4. E5144.MalformedEnum (missing value__ field)
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Sealed,
                mb.GetOrAddString("E5144"),
                mb.GetOrAddString("MalformedEnum"),
                enumRef,
                MetadataTokens.FieldDefinitionHandle(mb.GetRowCount(TableIndex.Field) + 1),
                MetadataTokens.MethodDefinitionHandle(1)
            )

            // 5. E5144.SampleAttribute : System.Attribute { .ctor(ByteEnum), public int TagField, public string LabelProp { get; set; } }
            let tagField = mb.AddFieldDefinition(
                FieldAttributes.Public,
                mb.GetOrAddString("TagField"),
                mb.GetOrAddBlob(BuildFieldSig((e SignatureTypeEncoder) -> e.Int32()))
            )
            let ctorSig = BlobBuilder()
            BlobEncoder(ctorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (ps ParametersEncoder) -> ps.AddParameter().Type().Type(byteEnum, isValueType: true)
                )
            let ctor = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName |
                MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString(".ctor"),
                mb.GetOrAddBlob(ctorSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let setterSig = BlobBuilder()
            BlobEncoder(setterSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (ps ParametersEncoder) -> ps.AddParameter().Type().String()
                )
            let setter = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("set_LabelProp"),
                mb.GetOrAddBlob(setterSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let sampleAttr = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("E5144"),
                mb.GetOrAddString("SampleAttribute"),
                attrRef,
                tagField,
                ctor
            )
            let propSig = BlobBuilder()
            BlobEncoder(propSig).PropertySignature(isInstanceProperty: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().String(),
                (_ ParametersEncoder) -> { }
            )
            let labelProp = mb.AddProperty(
                PropertyAttributes.None,
                mb.GetOrAddString("LabelProp"),
                mb.GetOrAddBlob(propSig)
            )
            mb.AddPropertyMap(sampleAttr, labelProp)
            mb.AddMethodSemantics(labelProp, MethodSemanticsAttributes.Setter, setter)
        }
    )

    private func BuildSyntheticInterfaceHierarchyPe() []uint8 -> BuildPeImageWithIdentity(
        "IfaceLib5144",
        Version(1, 0, 0, 0),
        string.Empty,
        ImmutableArray[uint8].Empty,
        (mb MetadataBuilder, coreLibRef EntityHandle, objRef EntityHandle) -> {
            let listRef = mb.AddTypeReference(
                coreLibRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )

            // IRoot
            let iRoot = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("I5144"),
                mb.GetOrAddString("IRoot"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )

            // IBase<V> : IRoot
            let iBase = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("I5144"),
                mb.GetOrAddString("IBase`1"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            mb.AddGenericParameter(iBase, GenericParameterAttributes.None, mb.GetOrAddString("V"), 0)
            mb.AddInterfaceImplementation(iBase, iRoot)

            // IMiddle<U> : IBase<U> (intentionally NOT flattened with IRoot!)
            let iMiddle = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("I5144"),
                mb.GetOrAddString("IMiddle`1"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            mb.AddGenericParameter(iMiddle, GenericParameterAttributes.None, mb.GetOrAddString("U"), 0)
            let iBaseOfU = BlobBuilder()
            let gi1 = BlobEncoder(iBaseOfU)
                .TypeSpecificationSignature()
                .GenericInstantiation(iBase, 1, isValueType: false)
            gi1.AddArgument().GenericTypeParameter(0)
            mb.AddInterfaceImplementation(iMiddle, mb.AddTypeSpecification(mb.GetOrAddBlob(iBaseOfU)))

            // IDerived<T> : IMiddle<List<T>>, IBase<T> (diamond to IRoot, non-flattened!)
            let iDerived = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("I5144"),
                mb.GetOrAddString("IDerived`1"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            mb.AddGenericParameter(iDerived, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)

            let iMiddleOfListT = BlobBuilder()
            let gi2 = BlobEncoder(iMiddleOfListT)
                .TypeSpecificationSignature()
                .GenericInstantiation(iMiddle, 1, isValueType: false)
            let giListT = gi2.AddArgument().GenericInstantiation(listRef, 1, isValueType: false)
            giListT.AddArgument().GenericTypeParameter(0)
            mb.AddInterfaceImplementation(iDerived, mb.AddTypeSpecification(mb.GetOrAddBlob(iMiddleOfListT)))

            let iBaseOfT = BlobBuilder()
            let gi3 = BlobEncoder(iBaseOfT)
                .TypeSpecificationSignature()
                .GenericInstantiation(iBase, 1, isValueType: false)
            gi3.AddArgument().GenericTypeParameter(0)
            mb.AddInterfaceImplementation(iDerived, mb.AddTypeSpecification(mb.GetOrAddBlob(iBaseOfT)))

            // Host<A>+INested,Iface<B> (nested + escaped interface name)
            let host = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("I5144"),
                mb.GetOrAddString("Host`1"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            mb.AddGenericParameter(host, GenericParameterAttributes.None, mb.GetOrAddString("A"), 0)
            let nestedIface = mb.AddTypeDefinition(
                TypeAttributes.NestedPublic | TypeAttributes.Interface | TypeAttributes.Abstract,
                default(StringHandle),
                mb.GetOrAddString("INested,Iface`1"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            mb.AddGenericParameter(nestedIface, GenericParameterAttributes.None, mb.GetOrAddString("A"), 0)
            mb.AddGenericParameter(nestedIface, GenericParameterAttributes.None, mb.GetOrAddString("B"), 1)
            mb.AddNestedType(nestedIface, host)
        }
    )

    private func BuildSingleEnumPe(
        assemblyName string,
        ns string,
        name string,
        encodeUnderlying(SignatureTypeEncoder) -> void
    ) []uint8 -> BuildPeImageWithIdentity(
        assemblyName,
        Version(1, 0, 0, 0),
        string.Empty,
        ImmutableArray[uint8].Empty,
        (mb MetadataBuilder, coreLibRef EntityHandle, _ EntityHandle) -> {
            let enumRef = mb.AddTypeReference(coreLibRef, mb.GetOrAddString("System"), mb.GetOrAddString("Enum"))
            let valueField = mb.AddFieldDefinition(
                FieldAttributes.Public | FieldAttributes.SpecialName | FieldAttributes.RTSpecialName,
                mb.GetOrAddString("value__"),
                mb.GetOrAddBlob(BuildFieldSig(encodeUnderlying))
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Sealed,
                mb.GetOrAddString(ns),
                mb.GetOrAddString(name),
                enumRef,
                valueField,
                MetadataTokens.MethodDefinitionHandle(1)
            )
        }
    )

    private func BuildGenericArrayAttributePe() []uint8 -> BuildPeImageWithIdentity(
        "GenAttrLib5144",
        Version(1, 0, 0, 0),
        string.Empty,
        ImmutableArray[uint8].Empty,
        (mb MetadataBuilder, coreLibRef EntityHandle, _ EntityHandle) -> {
            let attrRef = mb.AddTypeReference(coreLibRef, mb.GetOrAddString("System"), mb.GetOrAddString("Attribute"))
            let itemsField = mb.AddFieldDefinition(
                FieldAttributes.Public,
                mb.GetOrAddString("ItemsField"),
                mb.GetOrAddBlob(BuildFieldSig((e SignatureTypeEncoder) -> e.SZArray().GenericTypeParameter(0)))
            )
            let ctorSig = BlobBuilder()
            BlobEncoder(ctorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (ps ParametersEncoder) -> ps.AddParameter().Type().SZArray().GenericTypeParameter(0)
                )
            let ctor = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName |
                MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString(".ctor"),
                mb.GetOrAddBlob(ctorSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let setterSig = BlobBuilder()
            BlobEncoder(setterSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (ps ParametersEncoder) -> ps.AddParameter().Type().SZArray().GenericTypeParameter(0)
                )
            let setter = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("set_ItemsProp"),
                mb.GetOrAddBlob(setterSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let attrDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("G5144"),
                mb.GetOrAddString("GenericArrayAttr`1"),
                attrRef,
                itemsField,
                ctor
            )
            mb.AddGenericParameter(attrDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let propSig = BlobBuilder()
            BlobEncoder(propSig).PropertySignature(isInstanceProperty: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().SZArray().GenericTypeParameter(0),
                (_ ParametersEncoder) -> { }
            )
            let itemsProp = mb.AddProperty(
                PropertyAttributes.None,
                mb.GetOrAddString("ItemsProp"),
                mb.GetOrAddBlob(propSig)
            )
            mb.AddPropertyMap(attrDef, itemsProp)
            mb.AddMethodSemantics(itemsProp, MethodSemanticsAttributes.Setter, setter)
        }
    )

    private func BuildDerivedHidingAttributePe() []uint8 -> BuildPeImageWithIdentity(
        "HideAttrLib5144",
        Version(1, 0, 0, 0),
        string.Empty,
        ImmutableArray[uint8].Empty,
        (mb MetadataBuilder, coreLibRef EntityHandle, _ EntityHandle) -> {
            let attrRef = mb.AddTypeReference(coreLibRef, mb.GetOrAddString("System"), mb.GetOrAddString("Attribute"))

            let intGetSig = BlobBuilder()
            BlobEncoder(intGetSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Int32(),
                (_ ParametersEncoder) -> { }
            )
            let intSetSig = BlobBuilder()
            BlobEncoder(intSetSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (ps ParametersEncoder) -> ps.AddParameter().Type().Int32()
                )
            let strSetSig = BlobBuilder()
            BlobEncoder(strSetSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (ps ParametersEncoder) -> ps.AddParameter().Type().String()
                )
            let strGetSig = BlobBuilder()
            BlobEncoder(strGetSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().String(),
                (_ ParametersEncoder) -> { }
            )
            let intPropSig = BlobBuilder()
            BlobEncoder(intPropSig).PropertySignature(isInstanceProperty: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Int32(),
                (_ ParametersEncoder) -> { }
            )
            let strPropSig = BlobBuilder()
            BlobEncoder(strPropSig).PropertySignature(isInstanceProperty: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().String(),
                (_ ParametersEncoder) -> { }
            )

            // BaseAttribute: public int X { get; set; }, public string Y { set; },
            //                public int Z { get; set; }, public int F;
            let baseFieldF = mb.AddFieldDefinition(
                FieldAttributes.Public,
                mb.GetOrAddString("F"),
                mb.GetOrAddBlob(BuildFieldSig((e SignatureTypeEncoder) -> e.Int32()))
            )
            let baseGetX = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("get_X"),
                mb.GetOrAddBlob(intGetSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let baseSetX = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("set_X"),
                mb.GetOrAddBlob(intSetSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let baseSetY = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("set_Y"),
                mb.GetOrAddBlob(strSetSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let baseGetZ = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("get_Z"),
                mb.GetOrAddBlob(intGetSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let baseSetZ = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("set_Z"),
                mb.GetOrAddBlob(intSetSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let baseGetP = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("get_P"),
                mb.GetOrAddBlob(strGetSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let baseSetP = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("set_P"),
                mb.GetOrAddBlob(strSetSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let baseAttr = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("H5144"),
                mb.GetOrAddString("BaseAttribute"),
                attrRef,
                baseFieldF,
                baseGetX
            )
            let basePropX = mb.AddProperty(PropertyAttributes.None, mb.GetOrAddString("X"), mb.GetOrAddBlob(intPropSig))
            let basePropY = mb.AddProperty(PropertyAttributes.None, mb.GetOrAddString("Y"), mb.GetOrAddBlob(strPropSig))
            let basePropZ = mb.AddProperty(PropertyAttributes.None, mb.GetOrAddString("Z"), mb.GetOrAddBlob(intPropSig))
            let basePropP = mb.AddProperty(PropertyAttributes.None, mb.GetOrAddString("P"), mb.GetOrAddBlob(strPropSig))
            mb.AddPropertyMap(baseAttr, basePropX)
            mb.AddMethodSemantics(basePropX, MethodSemanticsAttributes.Getter, baseGetX)
            mb.AddMethodSemantics(basePropX, MethodSemanticsAttributes.Setter, baseSetX)
            mb.AddMethodSemantics(basePropY, MethodSemanticsAttributes.Setter, baseSetY)
            mb.AddMethodSemantics(basePropZ, MethodSemanticsAttributes.Getter, baseGetZ)
            mb.AddMethodSemantics(basePropZ, MethodSemanticsAttributes.Setter, baseSetZ)
            mb.AddMethodSemantics(basePropP, MethodSemanticsAttributes.Getter, baseGetP)
            mb.AddMethodSemantics(basePropP, MethodSemanticsAttributes.Setter, baseSetP)

            // DerivedAttribute : BaseAttribute {
            //   public new int X { get; }       // same type -> hides BaseAttribute.X
            //   public new string Z { get; }    // different type -> does NOT hide BaseAttribute.Z
            //   public readonly int F;          // fields do NOT hide base fields in reflection GetMembers
            //   public int P;                   // derived writable field does NOT override base writable property P
            // }
            let derivedFieldF = mb.AddFieldDefinition(
                FieldAttributes.Public | FieldAttributes.InitOnly,
                mb.GetOrAddString("F"),
                mb.GetOrAddBlob(BuildFieldSig((e SignatureTypeEncoder) -> e.Int32()))
            )
            let _ = mb.AddFieldDefinition(
                FieldAttributes.Public,
                mb.GetOrAddString("P"),
                mb.GetOrAddBlob(BuildFieldSig((e SignatureTypeEncoder) -> e.Int32()))
            )
            let derivedGetX = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("get_X"),
                mb.GetOrAddBlob(intGetSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let derivedGetZ = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("get_Z"),
                mb.GetOrAddBlob(strGetSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let derivedAttr = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("H5144"),
                mb.GetOrAddString("DerivedAttribute"),
                baseAttr,
                derivedFieldF,
                derivedGetX
            )
            let derivedPropX = mb.AddProperty(
                PropertyAttributes.None,
                mb.GetOrAddString("X"),
                mb.GetOrAddBlob(intPropSig)
            )
            let derivedPropZ = mb.AddProperty(
                PropertyAttributes.None,
                mb.GetOrAddString("Z"),
                mb.GetOrAddBlob(strPropSig)
            )
            mb.AddPropertyMap(derivedAttr, derivedPropX)
            mb.AddMethodSemantics(derivedPropX, MethodSemanticsAttributes.Getter, derivedGetX)
            mb.AddMethodSemantics(derivedPropZ, MethodSemanticsAttributes.Getter, derivedGetZ)
        }
    )

    private func BuildByRefFunctionPointerFieldPe() []uint8 -> BuildPeImageWithIdentity(
        "FnPtrRefLib5144",
        Version(1, 0, 0, 0),
        string.Empty,
        ImmutableArray[uint8].Empty,
        (mb MetadataBuilder, coreLibRef EntityHandle, objectRef EntityHandle) -> {
            let enumRef = mb.AddTypeReference(
                coreLibRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )
            // Field 1: IEnumerable<delegate*<ref int, void>[]>
            let paramRefSig = BlobBuilder()
            let paramRefInst = BlobEncoder(paramRefSig)
                .FieldSignature()
                .GenericInstantiation(enumRef, 1, isValueType: false)
            paramRefInst
                .AddArgument()
                .SZArray()
                .FunctionPointer()
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (ps ParametersEncoder) -> ps.AddParameter().Type(isByRef: true).Int32()
                )
            let f1 = mb.AddFieldDefinition(
                FieldAttributes.Public,
                mb.GetOrAddString("ParamRefIface"),
                mb.GetOrAddBlob(paramRefSig)
            )
            // Field 2: IEnumerable<delegate*<int, ref int>[]>
            let returnRefSig = BlobBuilder()
            let returnRefInst = BlobEncoder(returnRefSig)
                .FieldSignature()
                .GenericInstantiation(enumRef, 1, isValueType: false)
            returnRefInst
                .AddArgument()
                .SZArray()
                .FunctionPointer()
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Type(isByRef: true).Int32(),
                    (ps ParametersEncoder) -> ps.AddParameter().Type().Int32()
                )
            let _ = mb.AddFieldDefinition(
                FieldAttributes.Public,
                mb.GetOrAddString("ReturnRefIface"),
                mb.GetOrAddBlob(returnRefSig)
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("F5144"),
                mb.GetOrAddString("Holder"),
                objectRef,
                f1,
                MetadataTokens.MethodDefinitionHandle(1)
            )
        }
    )

    private func BuildDecodedListIntFieldPe() []uint8 -> BuildPeImageWithIdentity(
        "ListFieldLib5144",
        Version(1, 0, 0, 0),
        string.Empty,
        ImmutableArray[uint8].Empty,
        (mb MetadataBuilder, _ EntityHandle, objectRef EntityHandle) -> {
            let collectionsRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Collections"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                mb.GetOrAddBlob(
                    []uint8{
                        uint8(0xb0),
                        uint8(0x3f),
                        uint8(0x5f),
                        uint8(0x7f),
                        uint8(0x11),
                        uint8(0xd5),
                        uint8(0x0a),
                        uint8(0x3a)
                    }
                ),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let listRef = mb.AddTypeReference(
                collectionsRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("List`1")
            )
            let sig = BlobBuilder()
            let inst = BlobEncoder(sig).FieldSignature().GenericInstantiation(listRef, 1, isValueType: false)
            inst.AddArgument().Int32()
            let f1 = mb.AddFieldDefinition(FieldAttributes.Public, mb.GetOrAddString("IntList"), mb.GetOrAddBlob(sig))
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("L5144"),
                mb.GetOrAddString("Holder"),
                objectRef,
                f1,
                MetadataTokens.MethodDefinitionHandle(1)
            )
        }
    )

    private func ReadMemberRefParentKind(mb MetadataBuilder, handle MemberReferenceHandle) HandleKind {
        if mb.GetRowCount(TableIndex.Module) == 0 {
            mb.AddModule(
                0,
                mb.GetOrAddString("Probe5144.dll"),
                mb.GetOrAddGuid(Guid.NewGuid()),
                default(GuidHandle),
                default(GuidHandle)
            )
        }
        if mb.GetRowCount(TableIndex.Assembly) == 0 {
            mb.AddAssembly(
                mb.GetOrAddString("Probe5144"),
                Version(1, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                AssemblyHashAlgorithm.Sha1
            )
        }
        let pe = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(mb), BlobBuilder())
        let peBlob = BlobBuilder()
        let _ = pe.Serialize(peBlob)
        using let reader = PEReader(ImmutableArray.Create(peBlob.ToArray()))
        let mdReader = reader.GetMetadataReader()
        return mdReader.GetMemberReference(handle).Parent.Kind
    }

    private func BuildFieldSig(encode(SignatureTypeEncoder) -> void) BlobBuilder {
        let bb = BlobBuilder()
        encode(BlobEncoder(bb).FieldSignature())
        return bb
    }

    private func BuildPeImageWithIdentity(
        assemblyName string,
        version Version,
        cultureName string,
        publicKeyToken ImmutableArray[uint8],
        populate(MetadataBuilder, EntityHandle, EntityHandle) -> void
    ) []uint8 {
        let mb = MetadataBuilder()
        mb.AddModule(
            0,
            mb.GetOrAddString(assemblyName + ".dll"),
            mb.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        mb.AddAssembly(
            mb.GetOrAddString(assemblyName),
            version,
            if string.IsNullOrEmpty(cultureName) {
                default(StringHandle)
            } else {
                mb.GetOrAddString(cultureName)
            },
            if publicKeyToken.IsDefaultOrEmpty {
                default(BlobHandle)
            } else {
                mb.GetOrAddBlob(publicKeyToken)
            },
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let coreLibRef = mb.AddAssemblyReference(
            mb.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            mb.GetOrAddBlob(
                []uint8{
                    uint8(0xb0),
                    uint8(0x3f),
                    uint8(0x5f),
                    uint8(0x7f),
                    uint8(0x11),
                    uint8(0xd5),
                    uint8(0x0a),
                    uint8(0x3a)
                }
            ),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objRef = mb.AddTypeReference(coreLibRef, mb.GetOrAddString("System"), mb.GetOrAddString("Object"))
        mb.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            mb.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        populate(mb, coreLibRef, objRef)
        let peBuilder = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(mb), BlobBuilder())
        let peBlob = BlobBuilder()
        let _ = peBuilder.Serialize(peBlob)
        return peBlob.ToArray()
    }
}
