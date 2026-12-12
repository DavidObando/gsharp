// <copyright file="Issue5144EmitComparisonTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Emit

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
import System.Runtime.InteropServices
import Xunit

/// ADR-0209 PR 5a (#5144): Handle-backed emit foundations (`MetadataSymbolEmitter`,
/// symbol-keyed `MetadataTokenCache` tables, `WellKnownReferences` handle-backed lookups,
/// `NullableFlagsBuilder` handle-backed symbol support, and `MetadataSymbolEmitComparison`).
open class Issue5144EmitComparisonTests {
    // -------------------------------------------------------------------------
    // 1. AssemblyRef / TypeRef chains, type forwards, and D2 System.Runtime identity
    // -------------------------------------------------------------------------

    @Fact
    func TypeRef_TopLevelDeeplyNestedAndForwarded_EmitExactResolutionScopesAndDeduplicate() {
        let targetImage = BuildPeImage(
            "TargetImpl5144",
            Version(2, 3, 4, 5),
            (mb MetadataBuilder, _ EntityHandle, objRef EntityHandle) -> {
                let outer = mb.AddTypeDefinition(
                    TypeAttributes.Public | TypeAttributes.Class,
                    mb.GetOrAddString("N5144.Emit"),
                    mb.GetOrAddString("Outer"),
                    objRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
                let mid = mb.AddTypeDefinition(
                    TypeAttributes.NestedPublic | TypeAttributes.Class,
                    default(StringHandle),
                    mb.GetOrAddString("Middle"),
                    objRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
                mb.AddNestedType(mid, outer)
                let inner = mb.AddTypeDefinition(
                    TypeAttributes.NestedPublic | TypeAttributes.Class,
                    default(StringHandle),
                    mb.GetOrAddString("Inner"),
                    objRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
                mb.AddNestedType(inner, mid)
            }
        )
        let facadeImage = BuildPeImage(
            "Facade5144",
            Version(1, 0, 0, 0),
            (mb MetadataBuilder, _ EntityHandle, _ EntityHandle) -> {
                let targetAsm = mb.AddAssemblyReference(
                    mb.GetOrAddString("TargetImpl5144"),
                    Version(2, 3, 4, 5),
                    default(StringHandle),
                    default(BlobHandle),
                    default(AssemblyFlags),
                    default(BlobHandle)
                )
                mb.AddExportedType(
                    cast[TypeAttributes](0x00200000),
                    mb.GetOrAddString("N5144.Emit"),
                    mb.GetOrAddString("Outer"),
                    targetAsm,
                    0
                )
            }
        )

        let images = ImmutableArray.Create(
            ReferenceImage(facadeImage, nil, true),
            ReferenceImage(targetImage, nil, true)
        )
        let set = ReferenceImageSet(images)
        let forwarded = set.TryResolveNameInAssembly("Facade5144", "N5144.Emit.Outer")
        Assert.NotNull(forwarded)
        let directOuter = set.TryResolveNameInAssembly("TargetImpl5144", "N5144.Emit.Outer")
        Assert.NotNull(directOuter)
        let outerSym = set.GetTypeSymbol(forwarded!!)!!
        Assert.Same(outerSym, set.GetTypeSymbol(directOuter!!)!!)

        let innerSym = set.GetTypeSymbol(set.TryResolveName("N5144.Emit.Outer+Middle+Inner")!!)!!
        let asmRows = List[(AssemblyIdentity, AssemblyReferenceHandle)]()
        let trRows = List[(EntityHandle, string, string, TypeReferenceHandle)]()
        let mb = MetadataBuilder()
        let emitter = MetadataSymbolEmitter(
            mb,
            MetadataRowInterner(mb),
            MetadataTokenCache(),
            set,
            onAssemblyRefAdded: (id AssemblyIdentity, h AssemblyReferenceHandle) -> asmRows.Add((id, h)),
            onTypeRefAdded: (sc EntityHandle, ns string, name string, h TypeReferenceHandle) -> trRows.Add(
                (sc, ns, name, h)
            )
        )

        let innerRef1 = emitter.GetTypeReference(innerSym)
        let innerRef2 = emitter.GetTypeReference(innerSym)
        let outerRef = emitter.GetTypeReference(outerSym)
        Assert.Equal(innerRef1, innerRef2)

        // Exactly 1 AssemblyRef (to TargetImpl5144 v2.3.4.5, never Facade5144) and 3 nested TypeRef rows.
        Assert.Single(asmRows)
        Assert.Equal("TargetImpl5144", asmRows[0].Item1.Name)
        Assert.Equal(Version(2, 3, 4, 5), asmRows[0].Item1.Version)

        Assert.Equal(3, trRows.Count)
        Assert.Equal((EntityHandle(asmRows[0].Item2), "N5144.Emit", "Outer", outerRef), trRows[0])
        Assert.Equal((EntityHandle(trRows[0].Item4), "", "Middle", trRows[1].Item4), trRows[1])
        Assert.Equal((EntityHandle(trRows[1].Item4), "", "Inner", innerRef1), trRows[2])
    }

    @Fact
    func SystemRuntimeIdentity_UsesReferenceSetVersion_NotHostRuntimeVersion_Adr0209D2() {
        let syntheticRuntime = BuildPeImage(
            "System.Runtime",
            Version(8, 0, 0, 0),
            (_ MetadataBuilder, _ EntityHandle, _ EntityHandle) -> { }
        )
        let syntheticCoreLib = BuildPeImage(
            "System.Private.CoreLib",
            Version(8, 0, 0, 0),
            (mb MetadataBuilder, _ EntityHandle, _ EntityHandle) -> {
                mb.AddTypeDefinition(
                    TypeAttributes.Public | TypeAttributes.Class,
                    mb.GetOrAddString("System"),
                    mb.GetOrAddString("Object"),
                    default(EntityHandle),
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
            }
        )
        let set = ReferenceImageSet(
            ImmutableArray.Create(
                ReferenceImage(syntheticRuntime, nil, true),
                ReferenceImage(syntheticCoreLib, nil, true)
            )
        )
        let objSym = set.GetTypeSymbol(set.TryResolveNameInAssembly("System.Private.CoreLib", "System.Object")!!)!!
        let asmRows = List[(AssemblyIdentity, AssemblyReferenceHandle)]()
        let mb = MetadataBuilder()
        let emitter = MetadataSymbolEmitter(
            mb,
            MetadataRowInterner(mb),
            MetadataTokenCache(),
            set,
            onAssemblyRefAdded: (id AssemblyIdentity, h AssemblyReferenceHandle) -> asmRows.Add((id, h))
        )

        let _ = emitter.GetTypeReference(objSym)
        Assert.Single(asmRows)
        Assert.Equal("System.Runtime", asmRows[0].Item1.Name)
        // Must pick the reference set's v8.0.0.0 rather than the net10.0 host runtime version.
        Assert.Equal(Version(8, 0, 0, 0), asmRows[0].Item1.Version)
    }

    // -------------------------------------------------------------------------
    // 2. All ECMA-335 primitive codes, Decimal, TypedReference, and core MetadataTypeSymbols
    // -------------------------------------------------------------------------

    @Fact
    func EncodeType_AllBuiltInPrimitivesAndCoreDefinitions_ProduceExactEcma335Bytes() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!

        Assert.Equal("02", EncodeTypeHex(set, TypeSymbol.Bool))
        Assert.Equal("03", EncodeTypeHex(set, TypeSymbol.Char))
        Assert.Equal("04", EncodeTypeHex(set, TypeSymbol.Int8))
        Assert.Equal("05", EncodeTypeHex(set, TypeSymbol.UInt8))
        Assert.Equal("06", EncodeTypeHex(set, TypeSymbol.Int16))
        Assert.Equal("07", EncodeTypeHex(set, TypeSymbol.UInt16))
        Assert.Equal("08", EncodeTypeHex(set, TypeSymbol.Int32))
        Assert.Equal("09", EncodeTypeHex(set, TypeSymbol.UInt32))
        Assert.Equal("0A", EncodeTypeHex(set, TypeSymbol.Int64))
        Assert.Equal("0B", EncodeTypeHex(set, TypeSymbol.UInt64))
        Assert.Equal("0C", EncodeTypeHex(set, TypeSymbol.Float32))
        Assert.Equal("0D", EncodeTypeHex(set, TypeSymbol.Float64))
        Assert.Equal("0E", EncodeTypeHex(set, TypeSymbol.String))
        Assert.Equal("18", EncodeTypeHex(set, TypeSymbol.NInt))
        Assert.Equal("19", EncodeTypeHex(set, TypeSymbol.NUInt))
        Assert.Equal("1C", EncodeTypeHex(set, TypeSymbol.Object))
        Assert.Equal("0F01", EncodeTypeHex(set, PointerTypeSymbol.Get(TypeSymbol.Void)))

        // Core-library MetadataTypeSymbol for System.Int32 must still emit ELEMENT_TYPE_I4 (0x08),
        // never ELEMENT_TYPE_VALUETYPE TypeRef.
        let coreInt32 = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Int32))!!
        let coreString = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.String))!!
        Assert.Equal("08", EncodeTypeHex(set, coreInt32))
        Assert.Equal("0E", EncodeTypeHex(set, coreString))

        // System.Decimal and System.TypedReference encode as ELEMENT_TYPE_VALUETYPE (0x11) + TypeRef#1 (coded token 0x05).
        let decBytes = EncodeTypeHex(set, TypeSymbol.Decimal)
        Assert.Equal("1105", decBytes)
        let typedRefSym = set.GetTypeSymbol(set.WellKnown.TryGet("System.TypedReference")!!)!!
        Assert.Equal("1105", EncodeTypeHex(set, typedRefSym))
    }

    // -------------------------------------------------------------------------
    // 3. TypeSpec blobs: generics, nested generics, mixed source args, arrays, deep jagged,
    //    pointers, custom modifiers, function pointers, Nullable<T>, Tuple (2 & 9), Map, Slice
    // -------------------------------------------------------------------------

    @Fact
    func EncodeType_Arrays_VectorNonVectorMultiDimAndDeepJaggedStackSafe() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!

        // SZ-array int[] -> 1D 08
        Assert.Equal("1D08", EncodeTypeHex(set, set.GetArray(TypeSymbol.Int32)))
        Assert.Equal("1D08", EncodeTypeHex(set, SliceTypeSymbol.Get(TypeSymbol.Int32)))

        // Rank-1 non-vector int[*] -> ARRAY (14) I4 (08) rank=1 (01) numSizes=0 (00) numLoBounds=0 (00)
        Assert.Equal("1408010000", EncodeTypeHex(set, set.GetNonVectorArray(TypeSymbol.Int32)))

        // Rank-2 rectangular int[,] -> ARRAY (14) I4 (08) rank=2 (02) numSizes=0 (00) numLoBounds=2 (02) [0, 0]
        Assert.Equal("14080200020000", EncodeTypeHex(set, RectangularArrayTypeSymbol.Get(TypeSymbol.Int32, 2)))

        // Rank-3 rectangular string[,,] -> 14 0E 03 00 03 00 00 00
        Assert.Equal("140E030003000000", EncodeTypeHex(set, RectangularArrayTypeSymbol.Get(TypeSymbol.String, 3)))

        // Deep jagged array (depth 2,500) must encode iteratively without StackOverflowException.
        var deep TypeSymbol = TypeSymbol.Int32
        for var i = 0; i < 2500; i++ {
            deep = set.GetArray(deep)
        }
        let deepBytes = EncodeTypeBytes(set, deep)
        Assert.Equal(2501, deepBytes.Length)
        for var i = 0; i < 2500; i++ {
            Assert.Equal(uint8(0x1D), deepBytes[i])
        }
        Assert.Equal(uint8(0x08), deepBytes[2500])
    }

    @Fact
    func EncodeType_ConstructedNestedGenericsAndMixedImportedWithSourceStructTypeDef() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144EmitGen {",
                    "    public class Outer<T> {",
                    "        public class Inner<U> {",
                    "            public T First = default!;",
                    "            public U Second = default!;",
                    "        }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "EmitNestedGen5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("EmitNestedGen5144")!!
        let innerDef = TypeOf(module, "N5144EmitGen.Outer`1+Inner`1")

        // Nested generic instantiation concatenates outer + inner args: Outer<int>.Inner<string>.
        Assert.True(
            MetadataTypeSubstitution.TryConstructNested(
                set,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                innerDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out var nestedClosed
            )
        )
        let nestedHex = EncodeTypeHex(set, nestedClosed)
        // GENERICINST (15) CLASS (12) TypeRef#2 (Inner = coded 0x09) arity=2 (02) I4 (08) STRING (0E)
        Assert.Equal("15120902080E", nestedHex)

        // Mixed imported generic List<MySourceStruct> emits TypeDef handle for the source struct!
        let listDef = set.GetTypeSymbol(set.WellKnown.TryGet("System.Collections.Generic.List`1")!!)!!
        let srcTree = SyntaxTree.Parse(SourceText.From("package App\nstruct MySourceStruct { var X int32 }\n"))
        using let srcComp = Compilation(resolver, ownsReferences: false, srcTree)
        let sourceStruct = srcComp.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == "MySourceStruct")
        let importCtx = srcComp.GetImportContext()!!
        let mb = MetadataBuilder()
        let cache = MetadataTokenCache()
        let objRef = mb.AddTypeReference(
            default(EntityHandle),
            mb.GetOrAddString("System"),
            mb.GetOrAddString("Object")
        )
        let structTypeDef = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Sealed | TypeAttributes.SequentialLayout,
            mb.GetOrAddString("App"),
            mb.GetOrAddString("MySourceStruct"),
            objRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        cache.StructTypeDefs[sourceStruct] = structTypeDef

        let listOfSource = importCtx.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](sourceStruct))
        let emitter = MetadataSymbolEmitter(mb, MetadataRowInterner(mb), cache, set)
        let blob = BlobBuilder()
        emitter.EncodeType(BlobEncoder(blob).TypeSpecificationSignature(), listOfSource)
        let bytes = blob.ToArray()
        // GENERICINST (15) CLASS (12) TypeRef#2 (coded 0x09) arity=1 (01) VALUETYPE (11) TypeDef#1 (coded 0x04)
        Assert.Equal("151209011104", Convert.ToHexString(bytes))
    }

    @Fact
    func EncodeType_CustomModifiers_PreservesExactBlobOrderAndLegacyParitySwitch() {
        let modImage = BuildPeImage(
            "Modifiers5144",
            Version(1, 0, 0, 0),
            (mb MetadataBuilder, _ EntityHandle, objRef EntityHandle) -> {
                let modA = mb.AddTypeDefinition(
                    TypeAttributes.Public | TypeAttributes.Class,
                    mb.GetOrAddString("M"),
                    mb.GetOrAddString("ModA"),
                    objRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
                let modB = mb.AddTypeDefinition(
                    TypeAttributes.Public | TypeAttributes.Class,
                    mb.GetOrAddString("M"),
                    mb.GetOrAddString("ModB"),
                    objRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
                let modC = mb.AddTypeDefinition(
                    TypeAttributes.Public | TypeAttributes.Class,
                    mb.GetOrAddString("M"),
                    mb.GetOrAddString("ModC"),
                    objRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
                let holder = mb.AddTypeDefinition(
                    TypeAttributes.Public | TypeAttributes.Class,
                    mb.GetOrAddString("M"),
                    mb.GetOrAddString("Holder"),
                    objRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
                let sig = BlobBuilder()
                BlobEncoder(sig).MethodSignature(isInstanceMethod: false).Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (ps ParametersEncoder) -> {
                        let p = ps.AddParameter()
                        p
                            .CustomModifiers()
                            .AddModifier(modA, isOptional: true)
                            .AddModifier(modB, isOptional: false)
                            .AddModifier(modC, isOptional: true)
                        p.Type().Int32()
                    }
                )
                let _ = holder
                mb.AddMethodDefinition(
                    MethodAttributes.Public | MethodAttributes.Static,
                    MethodImplAttributes.IL,
                    mb.GetOrAddString("Take"),
                    mb.GetOrAddBlob(sig),
                    -1,
                    MetadataTokens.ParameterHandle(1)
                )
            }
        )
        let set = ReferenceImageSet(ImmutableArray.Create(ReferenceImage(modImage, nil, true)))
        let holder = set.GetTypeSymbol(set.TryResolveName("M.Holder")!!)!!
        let takeMethod = holder.Methods.Single((m MetadataMethodSymbol) -> m.Name == "Take")

        // Faithful ECMA-335 mode: modopt(ModA) modreq(ModB) modopt(ModC) int32
        // MethodSig: 00 01 01  [20 05] [1F 09] [20 0D] 08
        let faithfulMb = MetadataBuilder()
        let faithfulTr = List[(EntityHandle, string, string, TypeReferenceHandle)]()
        let faithful = MetadataSymbolEmitter(
            faithfulMb,
            MetadataRowInterner(faithfulMb),
            MetadataTokenCache(),
            set,
            legacyModifierParity: false,
            onTypeRefAdded: (sc EntityHandle, ns string, name string, h TypeReferenceHandle) -> faithfulTr.Add(
                (sc, ns, name, h)
            )
        )
        let faithfulBlob = BlobBuilder()
        faithful.EncodeMethodSignature(faithfulBlob, takeMethod)
        Assert.Equal("00010120051F09200D08", Convert.ToHexString(faithfulBlob.ToArray()))
        Assert.Equal([]string{"ModA", "ModB", "ModC"}, faithfulTr.Select((r) -> r.Item3).ToArray())

        // Legacy parity mode: required first (ModB), then optionals in reverse blob order (ModC, ModA).
        // MethodSig: 00 01 01 [1F 05] [20 09] [20 0D] 08
        let legacyMb = MetadataBuilder()
        let legacyTr = List[(EntityHandle, string, string, TypeReferenceHandle)]()
        let legacy = MetadataSymbolEmitter(
            legacyMb,
            MetadataRowInterner(legacyMb),
            MetadataTokenCache(),
            set,
            legacyModifierParity: true,
            onTypeRefAdded: (sc EntityHandle, ns string, name string, h TypeReferenceHandle) -> legacyTr.Add(
                (sc, ns, name, h)
            )
        )
        let legacyBlob = BlobBuilder()
        legacy.EncodeMethodSignature(legacyBlob, takeMethod)
        Assert.Equal("0001011F052009200D08", Convert.ToHexString(legacyBlob.ToArray()))
        Assert.Equal([]string{"ModB", "ModC", "ModA"}, legacyTr.Select((r) -> r.Item3).ToArray())
    }

    @Fact
    func EncodeType_FunctionPointers_ManagedAndUnmanagedCallConvModifiers_ExactBlob() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144FnPtr {",
                    "    public unsafe class Callbacks {",
                    "        public delegate*<int, string> Managed;",
                    "        public delegate* unmanaged[Cdecl, SuppressGCTransition]<int, void> UnmanagedMulti;",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "FnPtr5144",
            allowUnsafe: true
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("FnPtr5144")!!
        let callbacks = TypeOf(module, "N5144FnPtr.Callbacks")

        let managedField = callbacks.Fields.Single((f MetadataFieldSymbol) -> f.Name == "Managed")
        // FNPTR (1B) Default (00) paramCount=1 (01) ret=STRING (0E) param0=I4 (08)
        Assert.Equal("1B00010E08", EncodeTypeHex(set, managedField.FieldType))

        let unmanagedField = callbacks.Fields.Single((f MetadataFieldSymbol) -> f.Name == "UnmanagedMulti")
        let trNames = List[string]()
        let mb = MetadataBuilder()
        let emitter = MetadataSymbolEmitter(
            mb,
            MetadataRowInterner(mb),
            MetadataTokenCache(),
            set,
            onTypeRefAdded: (_ EntityHandle, _ string, name string, _ TypeReferenceHandle) -> trNames.Add(name)
        )
        let blob = BlobBuilder()
        emitter.EncodeType(BlobEncoder(blob).TypeSpecificationSignature(), unmanagedField.FieldType)
        // FNPTR (1B) Unmanaged (09) paramCount=1 (01) CMOD_OPT (20) TypeRef#1 (05) CMOD_OPT (20) TypeRef#2 (09) VOID (01) I4 (08)
        Assert.Equal("1B0901200520090108", Convert.ToHexString(blob.ToArray()))
        Assert.Equal(2, trNames.Count)
        Assert.Contains("CallConvCdecl", trNames)
        Assert.Contains("CallConvSuppressGCTransition", trNames)
    }

    @Fact
    func EncodeType_Tuples2And9WithTRest_Nullable_Map_FunctionTypes_AndRemapScopeIsolation() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!

        // 2-tuple (int32, string) -> GENERICINST (15) VALUETYPE (11) ValueTuple`2 (TypeRef#1 = 05) 02 I4 (08) STRING (0E)
        let tup2 = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String))
        Assert.Equal("15110502080E", EncodeTypeHex(set, tup2))

        // 9-tuple -> ValueTuple`8<T1..T7, ValueTuple`2<T8, T9>>
        let tup9 = TupleTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.String,
                TypeSymbol.Bool
            )
        )
        let trNames = List[string]()
        let mb = MetadataBuilder()
        let emitter = MetadataSymbolEmitter(
            mb,
            MetadataRowInterner(mb),
            MetadataTokenCache(),
            set,
            onTypeRefAdded: (_ EntityHandle, _ string, name string, _ TypeReferenceHandle) -> trNames.Add(name)
        )
        let tup9Blob = BlobBuilder()
        emitter.EncodeType(BlobEncoder(tup9Blob).TypeSpecificationSignature(), tup9)
        Assert.Equal([]string{"ValueTuple`8", "ValueTuple`2"}, trNames.ToArray())
        // 15 11 05 08 (7x 08) 15 11 09 02 0E 02
        Assert.Equal("1511050808080808080808151109020E02", Convert.ToHexString(tup9Blob.ToArray()))

        // Nullable<int32> vs Nullable<string> vs Platform<string>
        Assert.Equal("1511050108", EncodeTypeHex(set, NullableTypeSymbol.Get(TypeSymbol.Int32)))
        Assert.Equal("0E", EncodeTypeHex(set, NullableTypeSymbol.Get(TypeSymbol.String)))
        Assert.Equal("0E", EncodeTypeHex(set, PlatformTypeSymbol.Get(TypeSymbol.String)))

        // Map[string, int32] -> GENERICINST CLASS Dictionary`2 2 STRING I4
        let mapSym = MapTypeSymbol.Get(TypeSymbol.String, TypeSymbol.Int32)
        Assert.Equal("151205020E08", EncodeTypeHex(set, mapSym))

        // FunctionTypeSymbol: () -> void (Action) and (int32) -> string (Func`2<I4, STRING>)
        let action0 = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, TypeSymbol.Void)
        Assert.Equal("1205", EncodeTypeHex(set, action0))
        let func1 = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32), TypeSymbol.String)
        Assert.Equal("15120502080E", EncodeTypeHex(set, func1))

        // RemapScope isolation: same TypeParameterSymbol under two different remaps must produce distinct TypeSpecs!
        let tpTree = SyntaxTree.Parse(SourceText.From("package P5144Remap\nfunc Id[T](x T) T -> x\n"))
        using let tpComp = Compilation(resolver, ownsReferences: false, tpTree)
        let tp = tpComp.GlobalScope.Functions.Single((f FunctionSymbol) -> f.Name == "Id").TypeParameters[0]
        let listDef = set.GetTypeSymbol(set.WellKnown.TryGet("System.Collections.Generic.List`1")!!)!!
        let listOfTp = tpComp.GetImportContext()!!.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](tp))
        let remapMb = MetadataBuilder()
        let remapCache = MetadataTokenCache()
        let remaps = GenericRemapState()
        let remapEmitter = MetadataSymbolEmitter(remapMb, MetadataRowInterner(remapMb), remapCache, set, remaps)

        // Default scope: MVAR 0 (1E 00)
        let specDefault = remapEmitter.GetTypeSpecification(listOfTp)
        // Pushed SM class remap: tp -> VAR 2 (13 02)
        let ownerKey = TypeSymbol("SmKey")
        remaps.RegisterClassRemap(ownerKey, Dictionary[TypeParameterSymbol, int32](){[tp] = 2})
        var specRemapped TypeSpecificationHandle
        {
            using let _ = remaps.PushSmRemap(ownerKey)
            specRemapped = remapEmitter.GetTypeSpecification(listOfTp)
        }
        Assert.NotEqual(specDefault, specRemapped)
        Assert.Equal(2, remapCache.SymbolTypeSpecs.Count)
    }

    // -------------------------------------------------------------------------
    // 4. MemberRef & MethodSpec: instance, static, .ctor, generic methods,
    //    constructed generic parents (open !0/!!0), arrays, fields, ref fields, properties
    // -------------------------------------------------------------------------

    @Fact
    func MemberRefAndMethodSpec_OpenSignaturesConstructedParentsFieldsAndDedup() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144Members {",
                    "    public class Box<T> {",
                    "        public T Value;",
                    "        public Box(T initial) { Value = initial; }",
                    "        public T Get() => Value;",
                    "        public U Convert<U>(T input, U fallback) => fallback;",
                    "        public static void UnusedGeneric<M>() { }",
                    "        public T this[int idx] => Value;",
                    "    }",
                    "    public ref struct RefHolder {",
                    "        public ref byte RefField;",
                    "        public RefHolder(ref byte b) { RefField = ref b; }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "EmitMembers5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("EmitMembers5144")!!
        let boxDef = TypeOf(module, "N5144Members.Box`1")
        let boxInt = set.GetConstructed(boxDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let boxString = set.GetConstructed(boxDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))

        let mb = MetadataBuilder()
        let cache = MetadataTokenCache()
        let emitter = MetadataSymbolEmitter(mb, MetadataRowInterner(mb), cache, set)

        // Constructor .ctor(!0) on Box<int>: parent is TypeSpec, signature keeps !0 (0x13 0x00).
        let ctor = boxDef.Constructors.Single()
        let ctorSig = BlobBuilder()
        emitter.EncodeMethodSignature(ctorSig, ctor)
        // HASTHIS (20) paramCount=1 (01) VOID (01) VAR 0 (13 00)
        Assert.Equal("2001011300", Convert.ToHexString(ctorSig.ToArray()))
        let ctorRef1 = emitter.GetMethodReference(ctor, boxInt)
        let ctorRef2 = emitter.GetMethodReference(ctor, boxInt)
        let ctorRefStr = emitter.GetMethodReference(ctor, boxString)
        Assert.Equal(ctorRef1, ctorRef2)
        Assert.NotEqual(ctorRef1, ctorRefStr)

        // Generic instance method U Convert<U>(!0, !!0) on Box<int> instantiated with <string> -> MethodSpec!
        let convertMethod = boxDef.GetMethods("Convert").Single()
        let convertSig = BlobBuilder()
        emitter.EncodeMethodSignature(convertSig, convertMethod)
        // HASTHIS|GENERIC (30) genCount=1 (01) paramCount=2 (02) ret=MVAR 0 (1E 00) p0=VAR 0 (13 00) p1=MVAR 0 (1E 00)
        Assert.Equal("3001021E0013001E00", Convert.ToHexString(convertSig.ToArray()))
        let specStr = emitter.GetMethodEntityHandle(
            convertMethod,
            boxInt,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
        )
        let specBool = emitter.GetMethodEntityHandle(
            convertMethod,
            boxInt,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Bool)
        )
        Assert.Equal(HandleKind.MethodSpecification, specStr.Kind)
        Assert.NotEqual(specStr, specBool)

        // Unused generic parameter M<int>() vs M<string>() produce distinct MethodSpec rows.
        let unused = boxDef.GetMethods("UnusedGeneric").Single()
        let unusedInt = emitter.GetMethodEntityHandle(
            unused,
            boxInt,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        let unusedStr = emitter.GetMethodEntityHandle(
            unused,
            boxInt,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
        )
        Assert.NotEqual(unusedInt, unusedStr)

        // Field on constructed generic parent preserves !0 (FIELD 06, VAR 0 13 00).
        let valueField = boxDef.GetFields("Value").Single()
        let fieldSig = BlobBuilder()
        emitter.EncodeFieldSignature(fieldSig, valueField)
        Assert.Equal("061300", Convert.ToHexString(fieldSig.ToArray()))
        let fieldRefInt = emitter.GetFieldReference(valueField, boxInt)
        let fieldRefStr = emitter.GetFieldReference(valueField, boxString)
        Assert.NotEqual(fieldRefInt, fieldRefStr)

        // Property signature for indexer `T this[int idx]` -> PROPERTY|HASTHIS (28) paramCount=1 (01) ret=VAR 0 (13 00) p0=I4 (08).
        let indexer = boxDef.Indexers.Single()
        let propSig = BlobBuilder()
        emitter.EncodePropertySignature(propSig, indexer)
        Assert.Equal("2801130008", Convert.ToHexString(propSig.ToArray()))

        // C# 11 `ref byte` field -> FIELD (06) BYREF (10) U1 (05).
        let refHolder = TypeOf(module, "N5144Members.RefHolder")
        let refField = refHolder.GetFields("RefField").Single()
        let refFieldSig = BlobBuilder()
        emitter.EncodeFieldSignature(refFieldSig, refField)
        Assert.Equal("061005", Convert.ToHexString(refFieldSig.ToArray()))

        // Method on array parent: TypeSpec(SZARRAY STRING) parent.
        let arrayParent = emitter.GetTypeHandleForMember(set.GetArray(TypeSymbol.String))
        Assert.Equal(HandleKind.TypeSpecification, arrayParent.Kind)
    }

    // -------------------------------------------------------------------------
    // 5. WellKnownReferences handle-backed lookup parity
    // -------------------------------------------------------------------------

    @Fact
    func WellKnownReferences_HandleBackedLookup_MatchesReflectionRows() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!
        let tree = SyntaxTree.Parse(SourceText.From("package main\nfunc main() { }\n"))
        using let comp = Compilation(resolver, ownsReferences: false, tree)
        let bound = comp.BoundProgram
        let emitCtx = EmitContext(bound, resolver, "WellKnownTest", metadataOnly: false)
        let cache = MetadataTokenCache()
        let emitter = MetadataSymbolEmitter(emitCtx.Metadata, emitCtx.MetadataRows, cache, set)
        let wk = WellKnownReferences(
            emitCtx,
            (t Type) -> {
                let sym = set.GetTypeSymbol(set.TryResolveName(t.FullName!!)!!)!!
                return emitter.GetTypeReference(sym)
            },
            (_ MethodInfo) -> default(MemberReferenceHandle),
            cache,
            () -> emitter
        )

        Assert.True(wk.TryResolveWellKnownTypeRef(SpecialType.Object, out var objRef))
        Assert.Equal(wk.ObjectTypeRef, objRef)
        Assert.True(wk.TryResolveWellKnownTypeRef(SpecialType.ValueType, out var vtRef))
        Assert.Equal(wk.ValueTypeRef, vtRef)
        Assert.True(wk.TryResolveWellKnownTypeRef("System.Collections.Generic.List`1", out var listRef))
        Assert.False(listRef.IsNil)

        // Resolve Object..ctor() and String.Concat(string, string) via handle-backed WellKnownReferences.
        Assert.True(wk.TryResolveWellKnownMethodRef(SpecialType.Object, ".ctor", false, 0, out var objCtor))
        Assert.Equal(wk.ObjectCtorRef, objCtor)
        Assert.True(
            wk.TryResolveWellKnownMethodRef(
                "System.String",
                "Concat",
                true,
                ImmutableArray.Create("System.String", "System.String"),
                out var concatRef
            )
        )
        Assert.False(concatRef.IsNil)
        Assert.Equal(wk.GetStringConcatReference(), concatRef)
    }

    // -------------------------------------------------------------------------
    // 6. NullableFlagsBuilder byte-exact parity on handle-backed symbols
    // -------------------------------------------------------------------------

    @Fact
    func NullableFlagsBuilder_HandleBackedSymbols_MatchReflectionByteForByte() {
        using let resolver = DefaultHandleResolver()
        let set = resolver.ImageSet!!

        let guidSym = set.GetTypeSymbol(set.TryResolveName("System.Guid")!!)!!
        let sbSym = set.GetTypeSymbol(set.TryResolveName("System.Text.StringBuilder")!!)!!
        let listDef = set.GetTypeSymbol(set.WellKnown.TryGet("System.Collections.Generic.List`1")!!)!!
        let kvpDef = set.GetTypeSymbol(set.TryResolveName("System.Collections.Generic.KeyValuePair`2")!!)!!

        // Value type definition -> empty; reference type definition -> [1].
        Assert.Equal(ImmutableArray[uint8].Empty, NullableFlagsBuilder.Build(guidSym))
        Assert.Equal([]uint8{1}, NullableFlagsBuilder.Build(sbSym).ToArray())

        // Nullable<Guid> -> empty (transparent value-type lowering); Nullable<StringBuilder> -> [2].
        Assert.Equal(ImmutableArray[uint8].Empty, NullableFlagsBuilder.Build(NullableTypeSymbol.Get(guidSym)))
        Assert.Equal([]uint8{2}, NullableFlagsBuilder.Build(NullableTypeSymbol.Get(sbSym)).ToArray())

        // Platform<StringBuilder> -> [0].
        Assert.Equal([]uint8{0}, NullableFlagsBuilder.Build(PlatformTypeSymbol.Get(sbSym)).ToArray())

        // Constructed generic reference type: List<string?> -> [1, 2]; Platform(List<string?>) -> [0, 2]; Nullable(List<string?>) -> [2, 2].
        let listOfNullableStr = set.GetConstructed(
            listDef,
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(TypeSymbol.String))
        )
        Assert.Equal([]uint8{1, 2}, NullableFlagsBuilder.Build(listOfNullableStr).ToArray())
        Assert.Equal([]uint8{0, 2}, NullableFlagsBuilder.Build(PlatformTypeSymbol.Get(listOfNullableStr)).ToArray())
        Assert.Equal([]uint8{2, 2}, NullableFlagsBuilder.Build(NullableTypeSymbol.Get(listOfNullableStr)).ToArray())

        // Constructed generic value type: KeyValuePair<string?, int> -> [0, 2]; Nullable<KVP<string?, int>> -> [0, 2].
        let kvp = set.GetConstructed(
            kvpDef,
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(TypeSymbol.String), TypeSymbol.Int32)
        )
        Assert.Equal([]uint8{0, 2}, NullableFlagsBuilder.Build(kvp).ToArray())
        Assert.Equal([]uint8{0, 2}, NullableFlagsBuilder.Build(NullableTypeSymbol.Get(kvp)).ToArray())

        // MetadataArrayTypeSymbol: string?[] -> [1, 2]; int[] -> [1]; (string?[])! -> [0, 2].
        let arrNullableStr = set.GetArray(NullableTypeSymbol.Get(TypeSymbol.String))
        let arrInt = set.GetArray(TypeSymbol.Int32)
        Assert.Equal([]uint8{1, 2}, NullableFlagsBuilder.Build(arrNullableStr).ToArray())
        Assert.Equal([]uint8{1}, NullableFlagsBuilder.Build(arrInt).ToArray())
        Assert.Equal([]uint8{0, 2}, NullableFlagsBuilder.Build(PlatformTypeSymbol.Get(arrNullableStr)).ToArray())

        // MetadataModifiedTypeSymbol delegates transparently to its unmodified type.
        let modified = MetadataModifiers.Add(set, sbSym, isRequired: true, NullableTypeSymbol.Get(TypeSymbol.String))
        Assert.Equal([]uint8{2}, NullableFlagsBuilder.Build(modified).ToArray())
    }

    // -------------------------------------------------------------------------
    // 7. Compare-mode differential parity on rich fixture + live PE emission
    // -------------------------------------------------------------------------

    @Fact
    func CompareFixture_RichCSharpAssembly_ZeroEmitDisagreements() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "#nullable enable",
                    "using System;",
                    "using System.Collections.Generic;",
                    "namespace N5144CompareEmit {",
                    "    public enum Color { Red = 1, Blue = 2 }",
                    "    public struct Pair<A, B> {",
                    "        public A First;",
                    "        public B Second;",
                    "        public Pair(A a, B b) { First = a; Second = b; }",
                    "    }",
                    "    public class Outer<T> {",
                    "        public class Nested<U> {",
                    "            public T[] Items = Array.Empty<T>();",
                    "            public U[,] Grid = new U[0, 0];",
                    "            public Dictionary<T, List<U>>? Map;",
                    "            public int InitProp { get; init; }",
                    "            public void ByRefParams(in int a, ref T b, out U c) { c = default!; }",
                    "            public ref readonly T RefReturn(ref T slot) => ref slot;",
                    "            public R GenericMethod<R>(T x, U y, R z) => z;",
                    "            public decimal DecimalOp(decimal d, nint p, nuint q) => d;",
                    "            public unsafe void PtrOp(void* v, int** pp, delegate*<int, string> cb) { }",
                    "        }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "RichCompare5144",
            allowUnsafe: true
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let disagreements = MetadataSymbolEmitComparison.CompareFixture(resolver, set)
        Assert.Empty(disagreements)
    }

    @Fact
    func LiveEmission_MlcAndCompareModes_AreByteIdenticalWithZeroDisagreements() {
        let source = string.Join(
            "\n",
            []string{
                "package main",
                "import System",
                "import System.Collections.Generic",
                "struct Point {",
                "    var X int32",
                "    var Y int32",
                "}",
                "func main() int32 {",
                "    let list = List[Point]()",
                "    list.Add(Point{X: 3, Y: 4})",
                "    return list[0].X + list[0].Y",
                "}"
            }
        )
        let mlcBytes = EmitWithMode(source, MetadataModelMode.Mlc, out _)
        let compareBytes = EmitWithMode(source, MetadataModelMode.Compare, out var disagreements)
        Assert.Equal(int64(0), disagreements)
        Assert.Equal(mlcBytes, compareBytes)
    }

    // -------------------------------------------------------------------------
    // 8. Review-finding regressions (PR #6477)
    // -------------------------------------------------------------------------

    @Fact
    func EncodeType_VarArgsFunctionPointerWithOptionalParameters_EmitsSentinel0x41() {
        let varArgImage = BuildPeImage(
            "VarArgsFnPtr5144",
            Version(1, 0, 0, 0),
            (mb MetadataBuilder, _ EntityHandle, objRef EntityHandle) -> {
                mb.AddTypeDefinition(
                    TypeAttributes.Public | TypeAttributes.Class,
                    mb.GetOrAddString("V"),
                    mb.GetOrAddString("Callbacks"),
                    objRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )

                // Field 1: VARARG fnptr (int32, ..., string, bool) -> void  =>  1B 05 03 01 08 41 0E 02
                let sig1 = BlobBuilder()
                let fp1 = BlobEncoder(sig1).FieldSignature().FunctionPointer(
                    SignatureCallingConvention.VarArgs,
                    FunctionPointerAttributes.None,
                    0
                )
                fp1.Parameters(3, out var ret1, out var params1)
                ret1.Void()
                params1.AddParameter().Type().Int32()
                let opt1 = params1.StartVarArgs()
                opt1.AddParameter().Type().String()
                opt1.AddParameter().Type().Boolean()
                mb.AddFieldDefinition(FieldAttributes.Public, mb.GetOrAddString("WithOptional"), mb.GetOrAddBlob(sig1))

                // Field 2: VARARG fnptr (int32, string) -> void (no optional args => no 0x41 sentinel)  =>  1B 05 02 01 08 0E
                let sig2 = BlobBuilder()
                let fp2 = BlobEncoder(sig2).FieldSignature().FunctionPointer(
                    SignatureCallingConvention.VarArgs,
                    FunctionPointerAttributes.None,
                    0
                )
                fp2.Parameters(2, out var ret2, out var params2)
                ret2.Void()
                params2.AddParameter().Type().Int32()
                params2.AddParameter().Type().String()
                mb.AddFieldDefinition(FieldAttributes.Public, mb.GetOrAddString("RequiredOnly"), mb.GetOrAddBlob(sig2))

                // Field 3: VARARG fnptr (..., int32) -> void (0 required, 1 optional)  =>  1B 05 01 01 41 08
                let sig3 = BlobBuilder()
                let fp3 = BlobEncoder(sig3).FieldSignature().FunctionPointer(
                    SignatureCallingConvention.VarArgs,
                    FunctionPointerAttributes.None,
                    0
                )
                fp3.Parameters(1, out var ret3, out var params3)
                ret3.Void()
                let opt3 = params3.StartVarArgs()
                opt3.AddParameter().Type().Int32()
                mb.AddFieldDefinition(FieldAttributes.Public, mb.GetOrAddString("ZeroRequired"), mb.GetOrAddBlob(sig3))
            }
        )
        let set = ReferenceImageSet(ImmutableArray.Create(ReferenceImage(varArgImage, nil, true)))
        let holder = set.GetTypeSymbol(set.TryResolveName("V.Callbacks")!!)!!

        let withOpt = holder.GetFields("WithOptional").Single()
        let withOptFn = Assert.IsType[MetadataFunctionPointerTypeSymbol](withOpt.FieldType)
        Assert.Equal(SignatureCallingConvention.VarArgs, withOptFn.Header.CallingConvention)
        Assert.Equal(1, withOptFn.RequiredParameterCount)
        Assert.Equal(3, withOptFn.ParameterTypes.Length)
        Assert.Equal("1B05030108410E02", EncodeTypeHex(set, withOpt.FieldType))

        let reqOnly = holder.GetFields("RequiredOnly").Single()
        let reqOnlyFn = Assert.IsType[MetadataFunctionPointerTypeSymbol](reqOnly.FieldType)
        Assert.Equal(2, reqOnlyFn.RequiredParameterCount)
        Assert.Equal("1B050201080E", EncodeTypeHex(set, reqOnly.FieldType))

        let zeroReq = holder.GetFields("ZeroRequired").Single()
        let zeroReqFn = Assert.IsType[MetadataFunctionPointerTypeSymbol](zeroReq.FieldType)
        Assert.Equal(0, zeroReqFn.RequiredParameterCount)
        Assert.Equal("1B0501014108", EncodeTypeHex(set, zeroReq.FieldType))
    }

    @Fact
    func Compare_Net8SystemRuntimeOnNet10Host_NormalizesOnlyPermittedD2VersionAndKeepsOtherFieldsStrict() {
        let netPkt = ImmutableArray.Create(
            uint8(0xb0),
            uint8(0x3f),
            uint8(0x5f),
            uint8(0x7f),
            uint8(0x11),
            uint8(0xd5),
            uint8(0x0a),
            uint8(0x3a)
        )
        let otherPkt = ImmutableArray.Create(
            uint8(0x01),
            uint8(0x02),
            uint8(0x03),
            uint8(0x04),
            uint8(0x05),
            uint8(0x06),
            uint8(0x07),
            uint8(0x08)
        )
        let v8 = Version(8, 0, 0, 0)
        let v10 = Version(10, 0, 0, 0)

        // Permitted D2 difference: remapped System.Runtime host v10 vs target v8 with identical name, culture, PKT.
        let hostEntry = MetadataSymbolEmitComparison.AssemblyRefEntry(
            1,
            AssemblyIdentity("System.Runtime", v10, "", netPkt),
            isSystemRuntimeRemap: true
        )
        let targetEntry = MetadataSymbolEmitComparison.AssemblyRefEntry(
            1,
            AssemblyIdentity("System.Runtime", v8, "", netPkt),
            isSystemRuntimeRemap: true
        )
        Assert.True(
            MetadataSymbolEmitComparison.AssemblyRefRowsEqual(
                List[MetadataSymbolEmitComparison.AssemblyRefEntry](){hostEntry},
                List[MetadataSymbolEmitComparison.AssemblyRefEntry](){targetEntry},
                0,
                v8
            )
        )

        // All other identity fields and non-remapped rows must remain strictly checked.
        let wrongPkt = MetadataSymbolEmitComparison.AssemblyRefEntry(
            1,
            AssemblyIdentity("System.Runtime", v8, "", otherPkt),
            isSystemRuntimeRemap: true
        )
        Assert.False(
            MetadataSymbolEmitComparison.AssemblyRefRowsEqual(
                List[MetadataSymbolEmitComparison.AssemblyRefEntry](){hostEntry},
                List[MetadataSymbolEmitComparison.AssemblyRefEntry](){wrongPkt},
                0,
                v8
            )
        )
        let wrongCulture = MetadataSymbolEmitComparison.AssemblyRefEntry(
            1,
            AssemblyIdentity("System.Runtime", v8, "en-US", netPkt),
            isSystemRuntimeRemap: true
        )
        Assert.False(
            MetadataSymbolEmitComparison.AssemblyRefRowsEqual(
                List[MetadataSymbolEmitComparison.AssemblyRefEntry](){hostEntry},
                List[MetadataSymbolEmitComparison.AssemblyRefEntry](){wrongCulture},
                0,
                v8
            )
        )
        let wrongVersion = MetadataSymbolEmitComparison.AssemblyRefEntry(
            1,
            AssemblyIdentity("System.Runtime", Version(0, 0, 0, 0), "", netPkt),
            isSystemRuntimeRemap: true
        )
        Assert.False(
            MetadataSymbolEmitComparison.AssemblyRefRowsEqual(
                List[MetadataSymbolEmitComparison.AssemblyRefEntry](){hostEntry},
                List[MetadataSymbolEmitComparison.AssemblyRefEntry](){wrongVersion},
                0,
                v8
            )
        )
        let nonRemappedHost = MetadataSymbolEmitComparison.AssemblyRefEntry(
            1,
            AssemblyIdentity("System.Runtime", v10, "", netPkt),
            isSystemRuntimeRemap: false
        )
        let nonRemappedTarget = MetadataSymbolEmitComparison.AssemblyRefEntry(
            1,
            AssemblyIdentity("System.Runtime", v8, "", netPkt),
            isSystemRuntimeRemap: false
        )
        Assert.False(
            MetadataSymbolEmitComparison.AssemblyRefRowsEqual(
                List[MetadataSymbolEmitComparison.AssemblyRefEntry](){nonRemappedHost},
                List[MetadataSymbolEmitComparison.AssemblyRefEntry](){nonRemappedTarget},
                0,
                v8
            )
        )

        // End-to-end compare against a net8.0 System.Runtime PE (carrying the real .NET public key
        // so its PublicKeyToken is b03f5f7f11d50a3a) loaded on the net10.0 host:
        // System.Private.CoreLib!System.Object remaps to System.Runtime (host v10 vs target v8)
        // and must produce zero false Q25.typeref disagreements.
        var realPublicKey[]uint8
        {
            using let defaultRes = DefaultHandleResolver()
            let rtMod = defaultRes.ImageSet!!.FindModule("System.Runtime")!!
            realPublicKey = rtMod.Reader.GetBlobBytes(rtMod.Reader.GetAssemblyDefinition().PublicKey)
        }
        let tempDir = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144EmitComparisonTests).Assembly.Location)!!,
            "d2-mismatch-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(tempDir)
        try {
            let sysRuntimePath = Path.Combine(tempDir, "System.Runtime.dll")
            File.WriteAllBytes(sysRuntimePath, BuildSystemRuntimeImage(v8, realPublicKey))
            using let resolver = HandleResolver([]string{sysRuntimePath})
            let set = resolver.ImageSet!!
            let rtIdentity = set.FindModule("System.Runtime")!!.Identity
            Assert.Equal(v8, rtIdentity.Version)
            Assert.Equal(netPkt.ToArray(), rtIdentity.PublicKeyToken.ToArray())
            let disagreements = MetadataSymbolEmitComparison.Compare(resolver, set)
            let typeRefDisagreements = disagreements.Where((d ModelDisagreement) -> d.Question == "Q25.typeref")
                .ToList()
            Assert.Empty(typeRefDisagreements)
        } finally {
            if Directory.Exists(tempDir) {
                Directory.Delete(tempDir, recursive: true)
            }
        }
    }

    @Fact
    func CompareFixture_SingleConventionUnmanagedFunctionPointers_PreserveLegacyCallingConvention() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144SingleConvFnPtr {",
                    "    public unsafe class NativeHooks {",
                    "        public delegate* unmanaged[Cdecl]<int, void> CdeclHook;",
                    "        public delegate* unmanaged[Stdcall]<int, void> StdcallHook;",
                    "        public delegate* unmanaged[Cdecl]<int, string> CdeclMethod(delegate* unmanaged[Cdecl]<int, void> cb) => null;",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "SingleConvFnPtr5144",
            allowUnsafe: true
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("SingleConvFnPtr5144")!!
        let hooks = TypeOf(module, "N5144SingleConvFnPtr.NativeHooks")

        // Single-convention Cdecl encodes as FNPTR (1B) CDecl (01) paramCount=1 (01) VOID (01) I4 (08).
        Assert.Equal("1B01010108", EncodeTypeHex(set, hooks.GetFields("CdeclHook").Single().FieldType))
        // Single-convention Stdcall encodes as FNPTR (1B) StdCall (02) paramCount=1 (01) VOID (01) I4 (08).
        Assert.Equal("1B02010108", EncodeTypeHex(set, hooks.GetFields("StdcallHook").Single().FieldType))

        // CompareFixture must report zero disagreements on single-convention unmanaged function pointers.
        let disagreements = MetadataSymbolEmitComparison.CompareFixture(resolver, set)
        Assert.Empty(disagreements)
    }

    @Fact
    func ProductionSymbolEmitters_UseLegacyModifierParityOrder_WhileFaithfulModePreservesBlobOrder() {
        let modImage = BuildPeImage(
            "ProdModParity5144",
            Version(1, 0, 0, 0),
            (mb MetadataBuilder, _ EntityHandle, objRef EntityHandle) -> {
                let modA = mb.AddTypeDefinition(
                    TypeAttributes.Public | TypeAttributes.Class,
                    mb.GetOrAddString("P"),
                    mb.GetOrAddString("ModA"),
                    objRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
                let modB = mb.AddTypeDefinition(
                    TypeAttributes.Public | TypeAttributes.Class,
                    mb.GetOrAddString("P"),
                    mb.GetOrAddString("ModB"),
                    objRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
                let modC = mb.AddTypeDefinition(
                    TypeAttributes.Public | TypeAttributes.Class,
                    mb.GetOrAddString("P"),
                    mb.GetOrAddString("ModC"),
                    objRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
                let _ = mb.AddTypeDefinition(
                    TypeAttributes.Public | TypeAttributes.Class,
                    mb.GetOrAddString("P"),
                    mb.GetOrAddString("Holder"),
                    objRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
                let sig = BlobBuilder()
                BlobEncoder(sig).MethodSignature(isInstanceMethod: false).Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (ps ParametersEncoder) -> {
                        let p = ps.AddParameter()
                        p
                            .CustomModifiers()
                            .AddModifier(modA, isOptional: true)
                            .AddModifier(modB, isOptional: false)
                            .AddModifier(modC, isOptional: true)
                        p.Type().Int32()
                    }
                )
                mb.AddMethodDefinition(
                    MethodAttributes.Public | MethodAttributes.Static,
                    MethodImplAttributes.IL,
                    mb.GetOrAddString("Take"),
                    mb.GetOrAddBlob(sig),
                    -1,
                    MetadataTokens.ParameterHandle(1)
                )
            }
        )
        let tempDir = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144EmitComparisonTests).Assembly.Location)!!,
            "prod-mod-parity-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(tempDir)
        try {
            let modPath = Path.Combine(tempDir, "ProdModParity5144.dll")
            File.WriteAllBytes(modPath, modImage)
            using let resolver = HandleResolver([]string{modPath})
            let set = resolver.ImageSet!!
            let holder = set.GetTypeSymbol(set.TryResolveName("P.Holder")!!)!!
            let takeMethod = holder.GetMethods("Take").Single()

            let tree = SyntaxTree.Parse(SourceText.From("package main\nfunc main() { }\n"))
            using let comp = Compilation(resolver, ownsReferences: false, tree)
            let bound = comp.BoundProgram

            // 1. Production ImportedMemberRefFactory.GetSymbolEmitter() must use legacy parity (B/C/A).
            let rme = ReflectionMetadataEmitter(bound, resolver, "ProdParityTest", metadataOnly: false)
            let factoryEmitter = rme.memberRefs.GetSymbolEmitter()
            let factorySig = BlobBuilder()
            factoryEmitter.EncodeMethodSignature(factorySig, takeMethod)
            // Compute expected legacy-parity blob against the same MetadataBuilder/TypeRefs so coded tokens match.
            let expectedLegacy = MetadataSymbolEmitter(
                rme.emitCtx.Metadata,
                rme.emitCtx.MetadataRows,
                rme.cache,
                set,
                legacyModifierParity: true
            )
            let expectedLegacySig = BlobBuilder()
            expectedLegacy.EncodeMethodSignature(expectedLegacySig, takeMethod)
            Assert.Equal(expectedLegacySig.ToArray(), factorySig.ToArray())

            let faithful = MetadataSymbolEmitter(
                rme.emitCtx.Metadata,
                rme.emitCtx.MetadataRows,
                rme.cache,
                set,
                legacyModifierParity: false
            )
            let faithfulSig = BlobBuilder()
            faithful.EncodeMethodSignature(faithfulSig, takeMethod)
            Assert.NotEqual(faithfulSig.ToArray(), factorySig.ToArray())

            // 2. Production WellKnownReferences (localSymbolEmitter path) must also use legacy parity (B/C/A).
            let wkCtx = EmitContext(bound, resolver, "WellKnownModParity", metadataOnly: false)
            let wkCache = MetadataTokenCache()
            let wk = WellKnownReferences(
                wkCtx,
                (t Type) -> {
                    let sym = set.GetTypeSymbol(set.TryResolveName(t.FullName!!)!!)!!
                    return MetadataSymbolEmitter(
                        wkCtx.Metadata,
                        wkCtx.MetadataRows,
                        wkCache,
                        set,
                        legacyModifierParity: true
                    ).GetTypeReference(sym)
                },
                (_ MethodInfo) -> default(MemberReferenceHandle),
                wkCache
            )
            Assert.True(wk.TryResolveWellKnownMethodRef("P.Holder", "Take", true, 1, out var wkHandle))
            // Re-resolving with an explicit legacy-parity emitter sharing wkCache's TypeRefs
            // (with SymbolMethodRefs cleared so the signature blob is freshly encoded) must hit the
            // exact same MetadataRowInterner MemberRef row, whereas faithful order produces a distinct row.
            wkCache.SymbolMethodRefs.Clear()
            let wkLegacyRef = MetadataSymbolEmitter(
                wkCtx.Metadata,
                wkCtx.MetadataRows,
                wkCache,
                set,
                legacyModifierParity: true
            ).GetMethodReference(takeMethod)
            Assert.Equal(wkLegacyRef, wkHandle)
            wkCache.SymbolMethodRefs.Clear()
            let wkFaithfulRef = MetadataSymbolEmitter(
                wkCtx.Metadata,
                wkCtx.MetadataRows,
                wkCache,
                set,
                legacyModifierParity: false
            ).GetMethodReference(takeMethod)
            Assert.NotEqual(wkFaithfulRef, wkHandle)
        } finally {
            if Directory.Exists(tempDir) {
                Directory.Delete(tempDir, recursive: true)
            }
        }
    }

    @Fact
    func AssemblyRef_NonNeutralCulture_MatchesProductionEmptyCultureInLegacyParityAndPreservesCultureInFaithfulMode() {
        let culturedImage = BuildPeImageWithCulture(
            "CulturedLib5144",
            Version(1, 2, 3, 4),
            "en-US",
            (mb MetadataBuilder, _ EntityHandle, objRef EntityHandle) -> {
                let _ = mb.AddTypeDefinition(
                    TypeAttributes.Public | TypeAttributes.Class,
                    mb.GetOrAddString("C"),
                    mb.GetOrAddString("Item"),
                    objRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
            }
        )
        let tempDir = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144EmitComparisonTests).Assembly.Location)!!,
            "cultured-asm-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(tempDir)
        try {
            let culturedPath = Path.Combine(tempDir, "CulturedLib5144.dll")
            File.WriteAllBytes(culturedPath, culturedImage)
            using let resolver = HandleResolver([]string{culturedPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("CulturedLib5144")!!
            Assert.Equal("en-US", module.Identity.CultureName)
            let itemSym = TypeOf(module, "C.Item")

            // Legacy parity mode emits empty culture, matching production ImportedMemberRefFactory.GetAssemblyReference.
            let legacyAsmRows = List[AssemblyIdentity]()
            let legacyMb = MetadataBuilder()
            let legacyEmitter = MetadataSymbolEmitter(
                legacyMb,
                MetadataRowInterner(legacyMb),
                MetadataTokenCache(),
                set,
                legacyModifierParity: true,
                onAssemblyRefAdded: (id AssemblyIdentity, _ AssemblyReferenceHandle) -> legacyAsmRows.Add(id)
            )
            let _ = legacyEmitter.GetTypeReference(itemSym)
            Assert.Single(legacyAsmRows)
            Assert.Equal("", legacyAsmRows[0].CultureName)

            // Faithful mode preserves the non-neutral culture on the emitted AssemblyRef row.
            let faithfulAsmRows = List[AssemblyIdentity]()
            let faithfulMb = MetadataBuilder()
            let faithfulEmitter = MetadataSymbolEmitter(
                faithfulMb,
                MetadataRowInterner(faithfulMb),
                MetadataTokenCache(),
                set,
                legacyModifierParity: false,
                onAssemblyRefAdded: (id AssemblyIdentity, _ AssemblyReferenceHandle) -> faithfulAsmRows.Add(id)
            )
            let _ = faithfulEmitter.GetTypeReference(itemSym)
            Assert.Single(faithfulAsmRows)
            Assert.Equal("en-US", faithfulAsmRows[0].CultureName)

            // Differential comparison against the production-shaped reflection oracle must report zero disagreements.
            let disagreements = MetadataSymbolEmitComparison.CompareFixture(resolver, set)
            Assert.Empty(disagreements)
        } finally {
            if Directory.Exists(tempDir) {
                Directory.Delete(tempDir, recursive: true)
            }
        }
    }

    @Fact
    func EncodeType_ManagedFunctionPointerReturnModifier_DroppedInLegacyParityAndPreservedInFaithfulMode() {
        let fnPtrRetModImage = BuildPeImage(
            "FnPtrRetMod5144",
            Version(1, 0, 0, 0),
            (mb MetadataBuilder, _ EntityHandle, objRef EntityHandle) -> {
                let customMod = mb.AddTypeDefinition(
                    TypeAttributes.Public | TypeAttributes.Class,
                    mb.GetOrAddString("F"),
                    mb.GetOrAddString("CustomMod"),
                    objRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
                let _ = mb.AddTypeDefinition(
                    TypeAttributes.Public | TypeAttributes.Class,
                    mb.GetOrAddString("F"),
                    mb.GetOrAddString("Holder"),
                    objRef,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
                let fieldSig = BlobBuilder()
                let fp = BlobEncoder(fieldSig).FieldSignature().FunctionPointer(
                    SignatureCallingConvention.Default,
                    FunctionPointerAttributes.None,
                    0
                )
                fp.Parameters(1, out var retEnc, out var paramsEnc)
                retEnc.CustomModifiers().AddModifier(customMod, isOptional: true)
                retEnc.Type().Int32()
                paramsEnc.AddParameter().Type().Int32()
                mb.AddFieldDefinition(
                    FieldAttributes.Public,
                    mb.GetOrAddString("ManagedWithRetMod"),
                    mb.GetOrAddBlob(fieldSig)
                )
            }
        )
        let tempDir = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144EmitComparisonTests).Assembly.Location)!!,
            "fnptr-retmod-" + Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(tempDir)
        try {
            let dllPath = Path.Combine(tempDir, "FnPtrRetMod5144.dll")
            File.WriteAllBytes(dllPath, fnPtrRetModImage)
            using let resolver = HandleResolver([]string{dllPath})
            let set = resolver.ImageSet!!
            let module = set.FindModule("FnPtrRetMod5144")!!
            let holder = TypeOf(module, "F.Holder")
            let field = holder.GetFields("ManagedWithRetMod").Single()

            // Legacy parity mode drops non-calling-convention return modifiers on managed fnptrs: 1B 00 01 08 08.
            let legacyMb = MetadataBuilder()
            let legacyEmitter = MetadataSymbolEmitter(
                legacyMb,
                MetadataRowInterner(legacyMb),
                MetadataTokenCache(),
                set,
                legacyModifierParity: true
            )
            let legacyBlob = BlobBuilder()
            legacyEmitter.EncodeType(BlobEncoder(legacyBlob).TypeSpecificationSignature(), field.FieldType)
            Assert.Equal("1B00010808", Convert.ToHexString(legacyBlob.ToArray()))

            // Faithful mode preserves modopt(F.CustomMod): 1B 00 01 20 05 08 08.
            let faithfulMb = MetadataBuilder()
            let faithfulEmitter = MetadataSymbolEmitter(
                faithfulMb,
                MetadataRowInterner(faithfulMb),
                MetadataTokenCache(),
                set,
                legacyModifierParity: false
            )
            let faithfulBlob = BlobBuilder()
            faithfulEmitter.EncodeType(BlobEncoder(faithfulBlob).TypeSpecificationSignature(), field.FieldType)
            Assert.Equal("1B000120050808", Convert.ToHexString(faithfulBlob.ToArray()))

            // Differential comparison against reflection must agree with zero disagreements.
            let disagreements = MetadataSymbolEmitComparison.CompareFixture(resolver, set)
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

    private func EmitWithMode(source string, mode MetadataModelMode, out disagreements int64)[]uint8 {
        using let modeOverride = MetadataModel.Override(mode)
        using let measurements = CompilationMeasurements.Start("test")
        using let resolver = SampleReferences.CreateResolver()
        let tree = SyntaxTree.Parse(SourceText.From(source, "main.gs"))
        using let comp = Compilation(resolver, ownsReferences: false, tree){
            DebugInformation = DebugInformationOptions{Deterministic: true}
        }
        using let stream = MemoryStream()
        let result = comp.Emit(
            peStream: stream,
            pdbStream: nil,
            refStream: nil,
            assemblyName: "LiveParity5144",
            assemblyVersion: "1.0.0.0"
        )
        Assert.True(result.Success, string.Join("\n", result.Diagnostics.Select((d) -> d.ToString())))
        disagreements = measurements.GetCounter(MetadataModelComparison.CounterName)
        return stream.ToArray()
    }

    private func DefaultHandleResolver() ReferenceResolver {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        return SampleReferences.CreateResolver()
    }

    private func HandleResolver(extraRefs[]string) ReferenceResolver {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        return ReferenceResolver.WithReferences(extraRefs)
    }

    private func TypeOf(module MetadataModule, fullName string) MetadataTypeSymbol {
        Assert.True(module.TryGetDefinition(fullName, out var handle), "Missing type '$fullName'")
        return module.GetTypeSymbol(handle)
    }

    private func EncodeTypeBytes(set ReferenceImageSet, type TypeSymbol)[]uint8 {
        let mb = MetadataBuilder()
        let emitter = MetadataSymbolEmitter(mb, MetadataRowInterner(mb), MetadataTokenCache(), set)
        let blob = BlobBuilder()
        emitter.EncodeType(BlobEncoder(blob).TypeSpecificationSignature(), type)
        return blob.ToArray()
    }

    private func EncodeTypeHex(set ReferenceImageSet, type TypeSymbol) string -> Convert.ToHexString(
        EncodeTypeBytes(set, type)
    )

    private func BuildPeImage(
        assemblyName string,
        version Version,
        populate(MetadataBuilder, EntityHandle, EntityHandle) -> void
    )[]uint8 -> BuildPeImageWithCulture(assemblyName, version, string.Empty, populate)

    private func BuildPeImageWithCulture(
        assemblyName string,
        version Version,
        cultureName string,
        populate(MetadataBuilder, EntityHandle, EntityHandle) -> void
    )[]uint8 {
        let mb = MetadataBuilder()
        let moduleHandle = mb.AddModule(
            0,
            mb.GetOrAddString(assemblyName + ".dll"),
            mb.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let _ = moduleHandle
        mb.AddAssembly(
            mb.GetOrAddString(assemblyName),
            version,
            if cultureName.Length > 0 {
                mb.GetOrAddString(cultureName)
            } else {
                default(StringHandle)
            },
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.None
        )
        let moduleType = mb.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            mb.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let _ = moduleType
        let runtimeRef = mb.AddAssemblyReference(
            mb.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Object"))
        populate(mb, runtimeRef, objectRef)
        let peBuilder = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(mb), BlobBuilder())
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        return peBlob.ToArray()
    }

    private func BuildSystemRuntimeImage(version Version, publicKey[]uint8)[]uint8 {
        let mb = MetadataBuilder()
        let _ = mb.AddModule(
            0,
            mb.GetOrAddString("System.Runtime.dll"),
            mb.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        let _ = mb.AddAssembly(
            mb.GetOrAddString("System.Runtime"),
            version,
            default(StringHandle),
            if publicKey.Length > 0 {
                mb.GetOrAddBlob(publicKey)
            } else {
                default(BlobHandle)
            },
            if publicKey.Length > 0 {
                AssemblyFlags.PublicKey
            } else {
                default(AssemblyFlags)
            },
            AssemblyHashAlgorithm.Sha1
        )
        let _ = mb.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            mb.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let _ = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class,
            mb.GetOrAddString("System"),
            mb.GetOrAddString("Object"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let peBuilder = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(mb), BlobBuilder())
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        return peBlob.ToArray()
    }
}
