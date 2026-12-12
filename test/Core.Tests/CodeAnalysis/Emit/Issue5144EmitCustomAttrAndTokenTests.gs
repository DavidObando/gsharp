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
        let (encoder, _, _) = CreateAttrEncoder(set, compilationAssemblyName: "App5144")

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
        let (encoder, _, _) = CreateAttrEncoder(combined)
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
        Assert.True(resolver.TryResolveType("System.Int32", out var clrIntForBox))
        boxedTypeExpected.WriteSerializedString(clrIntForBox.AssemblyQualifiedName)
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

        // Array arguments: []int32, [*]int32, [,]int32.
        let enumSzArr = set.GetConstructed(enumDef, ImmutableArray.Create[TypeSymbol](set.GetArray(TypeSymbol.Int32)))
        Assert.Equal(
            "System.Collections.Generic.IEnumerable`1[[]int32].GetEnumerator",
            ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", enumSzArr)
        )
        let enumNonVec = set.GetConstructed(
            enumDef,
            ImmutableArray.Create[TypeSymbol](set.GetNonVectorArray(TypeSymbol.Int32))
        )
        Assert.Equal(
            "System.Collections.Generic.IEnumerable`1[[*]int32].GetEnumerator",
            ExplicitInterfaceMetadataNaming.GetMetadataName("GetEnumerator", enumNonVec)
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

    private func TagBytes(encoder MetadataCustomAttributeEncoder, type TypeSymbol)[]uint8 {
        let bb = BlobBuilder()
        encoder.WriteFieldOrPropertyType(bb, type)
        return bb.ToArray()
    }

    private func FixedArgHex(encoder MetadataCustomAttributeEncoder, type TypeSymbol, value object?) string {
        let bb = BlobBuilder()
        encoder.WriteFixedArg(bb, type, value)
        return Convert.ToHexString(bb.ToArray())
    }

    private func BuildSetWithExtraImage(baseSet ReferenceImageSet, extraPe[]uint8) ReferenceImageSet {
        let builder = ImmutableArray.CreateBuilder[ReferenceImage](baseSet.Modules.Length + 1)
        for m in baseSet.Modules {
            builder.Add(ReferenceImage(m.Image, m.Path, m.IsSearched))
        }
        builder.Add(ReferenceImage(extraPe, nil, true))
        return ReferenceImageSet(builder.MoveToImmutable())
    }

    private func BuildSyntheticEnumAndAttrPe()[]uint8 -> BuildPeImageWithIdentity(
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
            BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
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
            BlobEncoder(setterSig).MethodSignature(isInstanceMethod: true).Parameters(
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

    private func BuildSyntheticInterfaceHierarchyPe()[]uint8 -> BuildPeImageWithIdentity(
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
            let gi1 = BlobEncoder(iBaseOfU).TypeSpecificationSignature().GenericInstantiation(
                iBase,
                1,
                isValueType: false
            )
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
            let gi2 = BlobEncoder(iMiddleOfListT).TypeSpecificationSignature().GenericInstantiation(
                iMiddle,
                1,
                isValueType: false
            )
            let giListT = gi2.AddArgument().GenericInstantiation(listRef, 1, isValueType: false)
            giListT.AddArgument().GenericTypeParameter(0)
            mb.AddInterfaceImplementation(iDerived, mb.AddTypeSpecification(mb.GetOrAddBlob(iMiddleOfListT)))

            let iBaseOfT = BlobBuilder()
            let gi3 = BlobEncoder(iBaseOfT).TypeSpecificationSignature().GenericInstantiation(
                iBase,
                1,
                isValueType: false
            )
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
    )[]uint8 {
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
