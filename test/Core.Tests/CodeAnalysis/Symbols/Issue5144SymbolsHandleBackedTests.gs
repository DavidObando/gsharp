// <copyright file="Issue5144SymbolsHandleBackedTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.Tests
import GSharp.Tests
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
import System.Text
import System.Text.RegularExpressions
import Xunit

/// ADR-0209 PR 6f (#5144): source-level `.ClrType` regression guard and handle-backed (`ClrType == nil`)
/// behavioral & security tests for all migrated `Symbols/` consumer files.
open class Issue5144SymbolsHandleBackedTests {
    // -------------------------------------------------------------------------
    // 1. Source-level regression guard: 0 `.ClrType` / `ClrType:` code reads
    //    across all 27 migrated TypeSymbol.ClrType consumer files in Symbols/
    // -------------------------------------------------------------------------

    @Fact
    func No_ClrType_References_In_Migrated_6f_Symbols_Files() {
        let offenders = List[string]()
        let targets = []string{
            "src/Core/CodeAnalysis/Symbols/TypeMemberModel",
            "src/Core/CodeAnalysis/Symbols/ImportedClassSymbol",
            "src/Core/CodeAnalysis/Symbols/MapTypeSymbol",
            "src/Core/CodeAnalysis/Symbols/NativeProtocolMetadata",
            "src/Core/CodeAnalysis/Symbols/TupleTypeSymbol",
            "src/Core/CodeAnalysis/Symbols/StructSymbol",
            "src/Core/CodeAnalysis/Symbols/NullableLifting",
            "src/Core/CodeAnalysis/Symbols/ManagedReferenceTypes",
            "src/Core/CodeAnalysis/Symbols/FixedArrayAbi",
            "src/Core/CodeAnalysis/Symbols/FunctionSymbol",
            "src/Core/CodeAnalysis/Symbols/ChannelTypeSymbol",
            "src/Core/CodeAnalysis/Symbols/NullabilityAnnotatedTypeSymbol",
            "src/Core/CodeAnalysis/Symbols/LayoutHostTypes",
            "src/Core/CodeAnalysis/Symbols/InterfaceSymbol",
            "src/Core/CodeAnalysis/Symbols/DataPrintMembersModel",
            "src/Core/CodeAnalysis/Symbols/CompilerFeatureRequiredMetadata",
            "src/Core/CodeAnalysis/Symbols/SymbolSourceOrderComparer",
            "src/Core/CodeAnalysis/Symbols/SequenceTypeSymbol",
            "src/Core/CodeAnalysis/Symbols/AsyncReturnTypeNormalizer",
            "src/Core/CodeAnalysis/Symbols/AccessibilityChecker",
            "src/Core/CodeAnalysis/Symbols/TypeParameterSymbol",
            "src/Core/CodeAnalysis/Symbols/TupleElementNamesReader",
            "src/Core/CodeAnalysis/Symbols/NativeSliceTypes",
            "src/Core/CodeAnalysis/Symbols/MetadataStructLayout",
            "src/Core/CodeAnalysis/Symbols/LocalVariableSymbol",
            "src/Core/CodeAnalysis/Symbols/DataEqualityMemberModel",
            "src/Core/CodeAnalysis/Symbols/AsyncSequenceTypeSymbol"
        }
        Assert.Equal(27, targets.Length)
        for rel in targets {
            let fullPath = TestSource.SourcePath(rel)
            Assert.True(File.Exists(fullPath), "Expected source file not found: $fullPath")
            ScanFileForClrType(fullPath, offenders)
        }
        // StructSymbol and NullabilityAnnotatedTypeSymbol also had bare `ClrType` reads; verify 0 bare reads too.
        for bareTarget in[]string{
            "src/Core/CodeAnalysis/Symbols/StructSymbol",
            "src/Core/CodeAnalysis/Symbols/NullabilityAnnotatedTypeSymbol"
        } {
            let fullPath = TestSource.SourcePath(bareTarget)
            ScanFileForBareClrType(fullPath, offenders)
        }
        if offenders.Count > 0 {
            let sb = StringBuilder()
            sb.AppendLine(
                "ADR-0209 PR 6f regression: found ${offenders.Count} `ClrType` code reference(s) in migrated Symbols files:"
            )
            for offender in offenders {
                sb.AppendLine("  $offender")
            }
            Assert.Fail(sb.ToString())
        }
    }

    // -------------------------------------------------------------------------
    // 2. TypeMemberModel: GetNearestImportedBase, ResolveInheritedDataPositionalProperty
    //    (protected, protected internal, private protected, InternalsVisibleTo,
    //    generic base substitution), and ArePositionalRuntimeTypesEquivalent
    // -------------------------------------------------------------------------

    @Fact
    func TypeMemberModel_HandleBacked_InheritedDataPositionalProperty_Visibility_And_GenericSubstitution() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System.Runtime.CompilerServices;\n" +
                "[assembly: InternalsVisibleTo(\"FriendConsumer5144\")]\n" +
                "namespace Sym5144 {\n" +
                "    public class BaseModel<T> {\n" +
                "        public T PublicProp { get; init; } = default!;\n" +
                "        protected int ProtectedProp { get; }\n" +
                "        protected internal string ProtInternalProp { get; set; } = \"\";\n" +
                "        private protected int PrivateProtProp { get; }\n" +
                "        internal int InternalProp { get; }\n" +
                "        private readonly int _ro = 42;\n" +
                "        public ref readonly int RefReadOnlyProp => ref _ro;\n" +
                "        public int ShadowedByField;\n" +
                "    }\n" +
                "    public class DerivedHolder {\n" +
                "        public BaseModel<string> ClosedBase => null!;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "Sym5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod_ = set.FindModule("Sym5144Lib")!!
        let holder = RequireType(mod_, "Sym5144.DerivedHolder")
        let closedBase = holder.GetProperties("ClosedBase")[0].Signature.ReturnType
        Assert.Null(closedBase.ClrType)
        Assert.IsType[ConstructedMetadataTypeSymbol](closedBase)

        let derived = StructSymbol(
            name: "DerivedData",
            fields: ImmutableArray[FieldSymbol].Empty,
            accessibility: Accessibility.Public,
            declaration: nil,
            packageName: "TestPkg",
            isData: true,
            isInline: false,
            isClass: true,
            primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
            isOpen: false,
            baseClass: nil,
            clrType: nil
        )
        derived.SetImportedBaseType(closedBase)

        // GetNearestImportedBase must recognize handle-backed ImportedBaseType (ClrType == nil).
        Assert.Same(closedBase, TypeMemberModel.GetNearestImportedBase(derived))

        // Public generic-substituted init-only property (`T` -> `string`).
        Assert.True(
            TypeMemberModel.ResolveInheritedDataPositionalProperty(
                derived,
                ParameterSymbol("PublicProp", TypeSymbol.String),
                resolver,
                out var publicProp,
                out _,
                consumerAssemblyName: "ExternalConsumer5144",
                hasExplicitConsumerAssemblyName: true
            )
        )
        Assert.NotNull(publicProp)
        Assert.NotNull(publicProp.MetadataMember)
        Assert.Equal(Accessibility.Public, publicProp.GetterAccessibility)
        Assert.True(publicProp.IsInitOnly)

        // Protected property accessible from derived class in any assembly.
        Assert.True(
            TypeMemberModel.ResolveInheritedDataPositionalProperty(
                derived,
                ParameterSymbol("ProtectedProp", TypeSymbol.Int32),
                resolver,
                out var protProp,
                out _,
                consumerAssemblyName: "ExternalConsumer5144",
                hasExplicitConsumerAssemblyName: true
            )
        )
        Assert.Equal(Accessibility.Protected, protProp.GetterAccessibility)

        // `protected internal` property accessible from both external and friend consumers.
        Assert.True(
            TypeMemberModel.ResolveInheritedDataPositionalProperty(
                derived,
                ParameterSymbol("ProtInternalProp", TypeSymbol.String),
                resolver,
                out var protIntExternal,
                out _,
                consumerAssemblyName: "ExternalConsumer5144",
                hasExplicitConsumerAssemblyName: true
            )
        )
        Assert.Equal(Accessibility.Protected, protIntExternal.GetterAccessibility)
        Assert.True(
            TypeMemberModel.ResolveInheritedDataPositionalProperty(
                derived,
                ParameterSymbol("ProtInternalProp", TypeSymbol.String),
                resolver,
                out var protIntFriend,
                out _,
                consumerAssemblyName: "FriendConsumer5144",
                hasExplicitConsumerAssemblyName: true
            )
        )
        Assert.Equal(Accessibility.Internal, protIntFriend.GetterAccessibility)

        // `private protected` and `internal` denied to non-friend, allowed to InternalsVisibleTo friend.
        Assert.False(
            TypeMemberModel.ResolveInheritedDataPositionalProperty(
                derived,
                ParameterSymbol("PrivateProtProp", TypeSymbol.Int32),
                resolver,
                out _,
                out _,
                consumerAssemblyName: "ExternalConsumer5144",
                hasExplicitConsumerAssemblyName: true
            )
        )
        Assert.True(
            TypeMemberModel.ResolveInheritedDataPositionalProperty(
                derived,
                ParameterSymbol("PrivateProtProp", TypeSymbol.Int32),
                resolver,
                out var privProtFriend,
                out _,
                consumerAssemblyName: "FriendConsumer5144",
                hasExplicitConsumerAssemblyName: true
            )
        )
        Assert.Equal(Accessibility.Protected, privProtFriend.GetterAccessibility)

        Assert.False(
            TypeMemberModel.ResolveInheritedDataPositionalProperty(
                derived,
                ParameterSymbol("InternalProp", TypeSymbol.Int32),
                resolver,
                out _,
                out _,
                consumerAssemblyName: "ExternalConsumer5144",
                hasExplicitConsumerAssemblyName: true
            )
        )
        Assert.True(
            TypeMemberModel.ResolveInheritedDataPositionalProperty(
                derived,
                ParameterSymbol("InternalProp", TypeSymbol.Int32),
                resolver,
                out var intFriend,
                out _,
                consumerAssemblyName: "FriendConsumer5144",
                hasExplicitConsumerAssemblyName: true
            )
        )
        Assert.Equal(Accessibility.Internal, intFriend.GetterAccessibility)

        // Round-1 Finding 6: `ref readonly int` property carries a custom modifier over `ByRefTypeSymbol`;
        // inherited positional property resolution must strip modifiers to match `int32` and retain `RefReadOnly`.
        Assert.True(
            TypeMemberModel.ResolveInheritedDataPositionalProperty(
                derived,
                ParameterSymbol("RefReadOnlyProp", TypeSymbol.Int32),
                resolver,
                out var refRoProp,
                out _,
                consumerAssemblyName: "ExternalConsumer5144",
                hasExplicitConsumerAssemblyName: true
            )
        )
        Assert.Equal(RefKind.RefReadOnly, refRoProp.ReturnRefKind)
        Assert.Same(TypeSymbol.Int32, refRoProp.Type)

        // Field with same name blocks positional property reuse.
        Assert.False(
            TypeMemberModel.ResolveInheritedDataPositionalProperty(
                derived,
                ParameterSymbol("ShadowedByField", TypeSymbol.Int32),
                resolver,
                out _,
                out _,
                consumerAssemblyName: "FriendConsumer5144",
                hasExplicitConsumerAssemblyName: true
            )
        )
    }

    // -------------------------------------------------------------------------
    // 3. FixedArrayAbi, NativeSliceTypes, ManagedReferenceTypes: handle-backed
    //    validation, 100-level deep generic fixed arrays, distinct elements
    // -------------------------------------------------------------------------

    @Fact
    func FixedArrayAbi_And_NativeValues_HandleBacked_Validation_And_DeepFixedArrays() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace Vals5144 {\n" +
                "    public class Alpha {}\n" +
                "    public class Beta {}\n" +
                "}\n",
            assemblyName: "Vals5144Lib"
        )
        let valuesPath = typeof(Gsharp.Values.Slice[_]).Assembly.Location
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{valuesPath, fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let valuesMod = set.FindModule(NativeSliceTypes.AssemblyName)!!
        let userMod = set.FindModule("Vals5144Lib")!!
        let alpha = RequireType(userMod, "Vals5144.Alpha")
        let beta = RequireType(userMod, "Vals5144.Beta")
        let emptyDef = RequireType(valuesMod, "Gsharp.Values.FixedArrays.V1.Empty`1")
        let leafDef = RequireType(valuesMod, "Gsharp.Values.FixedArrays.V1.Leaf`1")
        let branchDef = RequireType(valuesMod, "Gsharp.Values.FixedArrays.V1.Branch`3")
        let sliceDef = RequireType(valuesMod, "Gsharp.Values.Slice`1")
        let roSliceDef = RequireType(valuesMod, "Gsharp.Values.ReadOnlySlice`1")
        let refDef = RequireType(valuesMod, "Gsharp.Values.ManagedRef`1")
        let roRefDef = RequireType(valuesMod, "Gsharp.Values.ReadOnlyManagedRef`1")
        let context = CompilationImportContext(set)

        let abi = FixedArrayAbi(typeof(Gsharp.Values.Slice[_]).Assembly)

        // Valid handle-backed Leaf<Alpha> and Branch<Alpha, Leaf<Alpha>, Leaf<Alpha>>.
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                leafDef,
                ImmutableArray.Create[TypeSymbol](alpha),
                out var leafAlpha,
                context
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                leafDef,
                ImmutableArray.Create[TypeSymbol](beta),
                out var leafBeta,
                context
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                emptyDef,
                ImmutableArray.Create[TypeSymbol](alpha),
                out var emptyAlpha,
                context
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                branchDef,
                ImmutableArray.Create[TypeSymbol](alpha, leafAlpha, leafAlpha),
                out var validBranch,
                context
            )
        )
        Assert.Null(validBranch.ClrType)
        Assert.True(FixedArrayAbi.IsCandidate(validBranch))
        Assert.True(FixedArrayAbi.ContainsCandidate(validBranch))
        Assert.False(FixedArrayAbi.IsCandidate(alpha))
        Assert.False(FixedArrayAbi.ContainsCandidate(alpha))
        abi.ValidateSignature(emptyAlpha)
        abi.ValidateSignature(leafAlpha)
        abi.ValidateSignature(validBranch)

        // Mismatched handle-backed elements (both have ClrType == nil) MUST be rejected!
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                branchDef,
                ImmutableArray.Create[TypeSymbol](alpha, leafAlpha, leafBeta),
                out var mismatchedBranch,
                context
            )
        )
        Assert.Throws[InvalidDataException](() -> abi.ValidateSignature(mismatchedBranch))

        // Contradictory element nullability on handle-backed Branch MUST be rejected!
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                leafDef,
                ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(alpha)),
                out var leafNullableAlpha,
                context
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                branchDef,
                ImmutableArray.Create[TypeSymbol](alpha, leafAlpha, leafNullableAlpha),
                out var contradictoryBranch,
                context
            )
        )
        Assert.Throws[InvalidDataException](() -> abi.ValidateSignature(contradictoryBranch))

        // Pointer to handle-backed fixed array MUST be rejected!
        Assert.Throws[InvalidDataException](() -> abi.ValidateSignature(PointerTypeSymbol.Get(leafAlpha)))

        // 100-level deep nested generic fixed array (Leaf<Leaf<...<Alpha>...>>) validates cleanly!
        var deep TypeSymbol = alpha
        for var i = 0; i < 100; i++ {
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    leafDef,
                    ImmutableArray.Create[TypeSymbol](deep),
                    out var wrapped,
                    context
                )
            )
            deep = wrapped
        }
        Assert.Null(deep.ClrType)
        Assert.True(FixedArrayAbi.ContainsCandidate(deep))
        abi.ValidateSignature(deep)

        // NativeSliceTypes.TryGetElement on handle-backed Slice<Alpha> / ReadOnlySlice<Alpha>
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                sliceDef,
                ImmutableArray.Create[TypeSymbol](alpha),
                out var sliceAlpha,
                context
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                roSliceDef,
                ImmutableArray.Create[TypeSymbol](alpha),
                out var roSliceAlpha,
                context
            )
        )
        Assert.Null(sliceAlpha.ClrType)
        Assert.True(NativeSliceTypes.TryGetElement(sliceAlpha, out var sliceElem, out var sliceRo))
        Assert.False(sliceRo)
        Assert.Same(alpha, sliceElem)
        Assert.True(NativeSliceTypes.TryGetElement(roSliceAlpha, out var roSliceElem, out var roSliceRo))
        Assert.True(roSliceRo)
        Assert.Same(alpha, roSliceElem)
        Assert.False(NativeSliceTypes.TryGetElement(NullableTypeSymbol.Get(sliceAlpha), out _, out _))

        // ManagedReferenceTypes.TryGetElement on handle-backed ManagedRef<Alpha> / ReadOnlyManagedRef<Alpha>
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                refDef,
                ImmutableArray.Create[TypeSymbol](alpha),
                out var refAlpha,
                context
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                roRefDef,
                ImmutableArray.Create[TypeSymbol](alpha),
                out var roRefAlpha,
                context
            )
        )
        Assert.Null(refAlpha.ClrType)
        Assert.True(ManagedReferenceTypes.TryGetElement(refAlpha, out var refElem, out var refRo))
        Assert.False(refRo)
        Assert.Same(alpha, refElem)
        Assert.True(ManagedReferenceTypes.TryGetElement(roRefAlpha, out var roRefElem, out var roRefRo))
        Assert.True(roRefRo)
        Assert.Same(alpha, roRefElem)
        Assert.False(ManagedReferenceTypes.TryGetElement(NullableTypeSymbol.Get(refAlpha), out _, out _))
    }

    // -------------------------------------------------------------------------
    // 4. AccessibilityChecker, CompilerFeatureRequiredMetadata, NativeProtocolMetadata,
    //    DataPrintMembersModel, DataEqualityMemberModel, StructSymbol, FunctionSymbol,
    //    TypeParameterSymbol, LocalVariableSymbol, SymbolSourceOrderComparer
    // -------------------------------------------------------------------------

    @Fact
    func Symbols_Consumers_HandleBacked_Accessibility_Records_Protocols_And_Attributes() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace SymConsumers5144 {\n" +
                "    public class BaseSvc {\n" +
                "        protected int Secret => 1;\n" +
                "    }\n" +
                "    public class MidSvc : BaseSvc {}\n" +
                "    public class OtherSvc {}\n" +
                "    public record class ImportedRec(int X, string Name);\n" +
                "    public class MyCustomAttr : Attribute {}\n" +
                "    public class CustomCtx {}\n" +
                "    public interface IPlainProto {}\n" +
                "    internal class HiddenType {}\n" +
                "}\n",
            assemblyName: "SymConsumers5144Lib"
        )
        let featureDir = Path.Combine(Path.GetDirectoryName(fixture.AssemblyPath)!!, "feature5144")
        Directory.CreateDirectory(featureDir)
        let featureDllPath = Path.Combine(featureDir, "FeatureProto5144.dll")
        EmitFeatureAndProtocolAssembly(featureDllPath, "FeatureProto5144")

        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath, featureDllPath})
        let set = resolver.ImageSet!!
        let mod_ = set.FindModule("SymConsumers5144Lib")!!
        let featureMod = set.FindModule("FeatureProto5144")!!
        let baseSvc = RequireType(mod_, "SymConsumers5144.BaseSvc")
        let midSvc = RequireType(mod_, "SymConsumers5144.MidSvc")
        let otherSvc = RequireType(mod_, "SymConsumers5144.OtherSvc")
        let importedRec = RequireType(mod_, "SymConsumers5144.ImportedRec")
        let myAttr = RequireType(mod_, "SymConsumers5144.MyCustomAttr")
        let customCtx = RequireType(mod_, "SymConsumers5144.CustomCtx")
        let plainProto = RequireType(mod_, "SymConsumers5144.IPlainProto")
        let hiddenType = RequireType(mod_, "SymConsumers5144.HiddenType")
        let futureType = RequireType(featureMod, "FeatureProto5144.FutureFeatureType")
        let nativeProto = RequireType(featureMod, "FeatureProto5144.INativeProto")

        Assert.Null(baseSvc.ClrType)
        Assert.Null(importedRec.ClrType)
        Assert.Null(futureType.ClrType)

        // AccessibilityChecker on handle-backed MetadataTypeSymbol hierarchy
        let derivedClass = StructSymbol(
            name: "DerivedFromMid",
            fields: ImmutableArray[FieldSymbol].Empty,
            accessibility: Accessibility.Public,
            declaration: nil,
            packageName: "TestPkg",
            isData: false,
            isInline: false,
            isClass: true,
            primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
            isOpen: false,
            baseClass: nil,
            clrType: nil
        )
        derivedClass.SetImportedBaseType(midSvc)
        let derivedMethod = FunctionSymbol(
            "Work",
            ImmutableArray[ParameterSymbol].Empty,
            TypeSymbol.Void,
            declaration: nil,
            $package: nil,
            accessibility: Accessibility.Public,
            receiverType: derivedClass
        )
        let unrelatedClass = StructSymbol(
            name: "Unrelated",
            fields: ImmutableArray[FieldSymbol].Empty,
            accessibility: Accessibility.Public,
            declaration: nil,
            packageName: "TestPkg",
            isData: false,
            isInline: false,
            isClass: true,
            primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
            isOpen: false,
            baseClass: nil,
            clrType: nil
        )
        unrelatedClass.SetImportedBaseType(otherSvc)
        let unrelatedMethod = FunctionSymbol(
            "Work",
            ImmutableArray[ParameterSymbol].Empty,
            TypeSymbol.Void,
            declaration: nil,
            $package: nil,
            accessibility: Accessibility.Public,
            receiverType: unrelatedClass
        )

        Assert.True(AccessibilityChecker.IsAccessible(Accessibility.Protected, baseSvc, derivedMethod))
        Assert.False(AccessibilityChecker.IsAccessible(Accessibility.Protected, baseSvc, unrelatedMethod))
        Assert.False(AccessibilityChecker.IsAccessible(Accessibility.Private, baseSvc, derivedMethod))
        Assert.True(AccessibilityChecker.IsAccessible(Accessibility.Public, baseSvc, unrelatedMethod))

        // CompilerFeatureRequiredMetadata on handle-backed type
        Assert.True(CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeSymbolFeature(futureType, out var unsupported))
        Assert.Equal("UnsupportedFutureFeature5144", unsupported.FeatureName)
        Assert.False(CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeSymbolFeature(baseSvc, out _))

        // NativeProtocolMetadata on handle-backed types
        Assert.True(NativeProtocolMetadata.IsPublic(baseSvc))
        Assert.False(NativeProtocolMetadata.IsPublic(hiddenType))
        Assert.True(NativeProtocolMetadata.IsProtocol(nativeProto))
        Assert.False(NativeProtocolMetadata.IsProtocol(plainProto))
        Assert.True(NativeProtocolMetadata.TypesMatch(baseSvc, baseSvc))
        Assert.False(NativeProtocolMetadata.TypesMatch(baseSvc, otherSvc))
        Assert.Contains(
            "SymConsumers5144.BaseSvc",
            NativeProtocolMetadata.Identity(baseSvc, "Local"),
            StringComparison.Ordinal
        )

        // DataEqualityMemberModel & DataPrintMembersModel on source data class inheriting handle-backed C# record
        let derivedData = StructSymbol(
            name: "DerivedRec",
            fields: ImmutableArray[FieldSymbol].Empty,
            accessibility: Accessibility.Public,
            declaration: nil,
            packageName: "TestPkg",
            isData: true,
            isInline: false,
            isClass: true,
            primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
            isOpen: false,
            baseClass: nil,
            clrType: nil
        )
        derivedData.SetImportedBaseType(importedRec)
        Assert.Same(importedRec, DataEqualityMemberModel.GetDirectBase(derivedData, out _))
        Assert.Same(importedRec, DataPrintMembersModel.GetBase(derivedData, out _))
        Assert.Equal(Accessibility.Protected, DataPrintMembersModel.GetRequiredAccessibility(derivedData))

        // StructSymbol.DerivesFromSystemAttribute on handle-backed Attribute subclass
        let derivedAttr = StructSymbol(
            name: "DerivedAttr",
            fields: ImmutableArray[FieldSymbol].Empty,
            accessibility: Accessibility.Public,
            declaration: nil,
            packageName: "TestPkg",
            isData: false,
            isInline: false,
            isClass: true,
            primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
            isOpen: false,
            baseClass: nil,
            clrType: nil
        )
        derivedAttr.SetImportedBaseType(myAttr)
        Assert.True(derivedAttr.DerivesFromSystemAttribute())
        Assert.False(derivedClass.DerivesFromSystemAttribute())

        // FunctionSymbol context parameter adoption with handle-backed Context type
        let fnWithCtx = FunctionSymbol(
            "Run",
            ImmutableArray.Create(ParameterSymbol("ctx", customCtx)),
            TypeSymbol.Void,
            declaration: nil,
            $package: nil
        )
        let adopted = fnWithCtx.AdoptDeclaredContextParameter(customCtx)
        Assert.NotNull(adopted)
        Assert.Equal("ctx", adopted!!.Name)
        let fnWithoutCtx = FunctionSymbol(
            "RunOther",
            ImmutableArray.Create(ParameterSymbol("x", baseSvc)),
            TypeSymbol.Void,
            declaration: nil,
            $package: nil
        )
        Assert.Null(fnWithoutCtx.AdoptDeclaredContextParameter(customCtx))
        let hidden = fnWithoutCtx.AddHiddenContextParameter(customCtx)
        Assert.NotNull(hidden)
        Assert.Same(customCtx, hidden!!.Type)

        // TypeParameterSymbol.IsNonUniversalReferenceClassConstraint on handle-backed types
        let objectMeta = RequireCoreLibType(set, "System.Object")
        let valueTypeMeta = RequireCoreLibType(set, "System.ValueType")
        let enumMeta = RequireCoreLibType(set, "System.Enum")
        Assert.True(TypeParameterSymbol.IsNonUniversalReferenceClassConstraint(baseSvc))
        Assert.False(TypeParameterSymbol.IsNonUniversalReferenceClassConstraint(plainProto))
        Assert.False(TypeParameterSymbol.IsNonUniversalReferenceClassConstraint(objectMeta))
        Assert.False(TypeParameterSymbol.IsNonUniversalReferenceClassConstraint(valueTypeMeta))
        Assert.False(TypeParameterSymbol.IsNonUniversalReferenceClassConstraint(enumMeta))

        // LocalVariableSymbol.CanInlineConstantValue with handle-backed Nullable<int>
        let nullableDef = RequireCoreLibType(set, "System.Nullable`1")
        let context = CompilationImportContext(set)
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                nullableDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var metaNullableInt,
                context
            )
        )
        let nullConstNullableVt = LocalVariableSymbol("c1", isReadOnly: true, metaNullableInt){
            IsConst = true,
            ConstantValue = nil
        }
        let nullConstRef = LocalVariableSymbol("c2", isReadOnly: true, baseSvc){IsConst = true, ConstantValue = nil}
        Assert.False(nullConstNullableVt.CanInlineConstantValue)
        Assert.True(nullConstRef.CanInlineConstantValue)

        // SymbolSourceOrderComparer deterministic ordering over handle-backed parameter types
        let fnA = FunctionSymbol(
            "Overload",
            ImmutableArray.Create(ParameterSymbol("p", baseSvc)),
            TypeSymbol.Void,
            declaration: nil,
            $package: nil
        )
        let fnB = FunctionSymbol(
            "Overload",
            ImmutableArray.Create(ParameterSymbol("p", otherSvc)),
            TypeSymbol.Void,
            declaration: nil,
            $package: nil
        )
        let cmpAB = SymbolSourceOrderComparer.Instance.Compare(fnA, fnB)
        let cmpBA = SymbolSourceOrderComparer.Instance.Compare(fnB, fnA)
        Assert.NotEqual(0, cmpAB)
        Assert.Equal(-cmpAB, cmpBA)
    }

    // -------------------------------------------------------------------------
    // 5. Security & soundness: unsigned framework-name spoof rejection AND
    //    30-level shared generic DAG linear-time guarantee!
    // -------------------------------------------------------------------------

    @Fact
    func Unsigned_Framework_Spoof_Types_Are_Rejected_Across_Symbols_Consumers() {
        using let spoofFixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace System {\n" +
                "    public class Attribute {}\n" +
                "    public struct ValueTuple<T1, T2> { public T1 Item1; public T2 Item2; }\n" +
                "}\n" +
                "namespace System.Text {\n" +
                "    public class StringBuilder {}\n" +
                "}\n" +
                "namespace System.Threading.Tasks {\n" +
                "    public class Task {}\n" +
                "    public class Task<T> {}\n" +
                "    public struct ValueTask {}\n" +
                "    public struct ValueTask<T> {}\n" +
                "}\n" +
                "namespace System.Collections.Generic {\n" +
                "    public class Dictionary<TKey, TValue> {}\n" +
                "    public interface IEnumerable<out T> {}\n" +
                "}\n" +
                "namespace System.Threading.Channels {\n" +
                "    public class Channel<T> {}\n" +
                "}\n" +
                "namespace SpoofConsumer {\n" +
                "    public class FakeAttrSub : System.Attribute {}\n" +
                "    public class Pair<T1, T2> {}\n" +
                "}\n",
            assemblyName: "UnsignedSpoof5144"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{spoofFixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let spoofMod = set.FindModule("UnsignedSpoof5144")!!
        let context = CompilationImportContext(set)

        let spoofTask = RequireType(spoofMod, "System.Threading.Tasks.Task")
        let spoofTask1 = RequireType(spoofMod, "System.Threading.Tasks.Task`1")
        let spoofValueTask = RequireType(spoofMod, "System.Threading.Tasks.ValueTask")
        let spoofValueTask1 = RequireType(spoofMod, "System.Threading.Tasks.ValueTask`1")
        let spoofSb = RequireType(spoofMod, "System.Text.StringBuilder")
        let spoofDict = RequireType(spoofMod, "System.Collections.Generic.Dictionary`2")
        let spoofEnum = RequireType(spoofMod, "System.Collections.Generic.IEnumerable`1")
        let spoofVt2 = RequireType(spoofMod, "System.ValueTuple`2")
        let spoofChan = RequireType(spoofMod, "System.Threading.Channels.Channel`1")
        let fakeAttrSub = RequireType(spoofMod, "SpoofConsumer.FakeAttrSub")
        let pairDef = RequireType(spoofMod, "SpoofConsumer.Pair`2")

        // Real BCL Task / ValueTask / StringBuilder / Dictionary / IEnumerable / ValueTuple MUST succeed.
        let realTask = RequireCoreLibType(set, "System.Threading.Tasks.Task")
        let realTask1 = RequireCoreLibType(set, "System.Threading.Tasks.Task`1")
        let realValueTask = RequireCoreLibType(set, "System.Threading.Tasks.ValueTask")
        let realValueTask1 = RequireCoreLibType(set, "System.Threading.Tasks.ValueTask`1")
        let realSb = RequireCoreLibType(set, "System.Text.StringBuilder")
        let realDict = RequireCoreLibType(set, "System.Collections.Generic.Dictionary`2")
        let realEnum = RequireCoreLibType(set, "System.Collections.Generic.IEnumerable`1")
        let realVt2 = RequireCoreLibType(set, "System.ValueTuple`2")

        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                realTask1,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var realTaskInt,
                context
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                realValueTask1,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out var realVtStr,
                context
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                realDict,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Int32),
                out var realDictSI,
                context
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                realEnum,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var realEnumI,
                context
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                realVt2,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String),
                out var realTupleIS,
                context
            )
        )

        Assert.True(AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(realTask, out var a1, out var vt1))
        Assert.Same(TypeSymbol.Void, a1)
        Assert.False(vt1)
        Assert.True(AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(realTaskInt, out var a2, out var vt2))
        Assert.Same(TypeSymbol.Int32, a2)
        Assert.False(vt2)
        Assert.True(AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(realValueTask, out var a3, out var vt3))
        Assert.Same(TypeSymbol.Void, a3)
        Assert.True(vt3)
        Assert.True(AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(realVtStr, out var a4, out var vt4))
        Assert.Same(TypeSymbol.String, a4)
        Assert.True(vt4)
        Assert.True(DataPrintMembersModel.IsStringBuilder(realSb))
        Assert.True(MapTypeSymbol.TryGetMapShape(realDictSI, out var dk, out var dv))
        Assert.Same(TypeSymbol.String, dk)
        Assert.Same(TypeSymbol.Int32, dv)
        Assert.True(SequenceTypeSymbol.TryGetEnumerableInterfaceShape(realEnumI, out _, out var seqElem))
        Assert.Same(TypeSymbol.Int32, seqElem)
        Assert.True(TupleTypeSymbol.TryGetTupleShape(realTupleIS, out var realTupleElems))
        Assert.Equal(2, realTupleElems.Length)

        // Unsigned spoofs MUST be rejected by every consumer!
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                spoofTask1,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var spoofTaskInt,
                context
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                spoofValueTask1,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out var spoofVtStr,
                context
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                spoofDict,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Int32),
                out var spoofDictSI,
                context
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                spoofEnum,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var spoofEnumI,
                context
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                spoofVt2,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String),
                out var spoofTupleIS,
                context
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                spoofChan,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var spoofChanI,
                context
            )
        )

        Assert.False(AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(spoofTask, out _, out _))
        Assert.False(AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(spoofTaskInt, out _, out _))
        Assert.False(AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(spoofValueTask, out _, out _))
        Assert.False(AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(spoofVtStr, out _, out _))
        Assert.False(DataPrintMembersModel.IsStringBuilder(spoofSb))
        Assert.False(MapTypeSymbol.TryGetMapShape(spoofDictSI, out _, out _))
        Assert.False(SequenceTypeSymbol.TryGetEnumerableInterfaceShape(spoofEnumI, out _, out _))
        Assert.False(TupleTypeSymbol.TryGetTupleShape(spoofTupleIS, out _))
        Assert.False(ChannelTypeSymbol.TryGetChannelShape(spoofChanI, out _, out _, out _))

        let fakeAttrClass = StructSymbol(
            name: "FakeDerivedAttr",
            fields: ImmutableArray[FieldSymbol].Empty,
            accessibility: Accessibility.Public,
            declaration: nil,
            packageName: "TestPkg",
            isData: false,
            isInline: false,
            isClass: true,
            primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
            isOpen: false,
            baseClass: nil,
            clrType: nil
        )
        fakeAttrClass.SetImportedBaseType(fakeAttrSub)
        Assert.False(fakeAttrClass.DerivesFromSystemAttribute())

        // Round-1 Finding 8: use a consumer-dependent source leaf so two separate CompilationImportContexts
        // produce genuinely distinct ConstructedMetadataTypeSymbol instances (`NotSame`) at every level,
        // bypassing the ReferenceEquals short-circuit and proving memoization handles 30-level DAGs in linear time!
        let dagLeaf = StructSymbol(
            name: "DagLeaf5144",
            fields: ImmutableArray[FieldSymbol].Empty,
            accessibility: Accessibility.Public,
            declaration: nil,
            packageName: "TestPkg",
            isData: false,
            isInline: false,
            isClass: true,
            primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
            isOpen: false,
            baseClass: nil,
            clrType: nil
        )
        let altContext = CompilationImportContext(set)
        var dagLeft TypeSymbol = dagLeaf
        var dagRight TypeSymbol = dagLeaf
        for var level = 0; level < 30; level++ {
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    pairDef,
                    ImmutableArray.Create[TypeSymbol](dagLeft, dagLeft),
                    out var nextLeft,
                    context
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    pairDef,
                    ImmutableArray.Create[TypeSymbol](dagRight, dagRight),
                    out var nextRight,
                    altContext
                )
            )
            Assert.NotSame(nextLeft, nextRight)
            dagLeft = nextLeft
            dagRight = nextRight
        }
        Assert.NotSame(dagLeft, dagRight)
        // ADR-0238: an exponential walk of the 2^30-leaf DAG never finishes; the guard stops it.
        CompilerEventRecorder.RunWithinHangGuard(
            "30-level shared generic DAG queries",
            () -> {
                Assert.True(TypeMemberModel.ArePositionalRuntimeTypesEquivalent(dagLeft, dagRight))
                Assert.False(CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeSymbolFeature(dagLeft, out _))
                Assert.True(MetadataTypeSymbolQueries.ContainsHandleBackedSymbol(dagLeft))
            }
        )
    }

    // -------------------------------------------------------------------------
    // 6. Round-1 Copilot review regressions (Findings 1–5, 7)
    // -------------------------------------------------------------------------

    @Fact
    func Round1_Findings1And2_DataClass_Inheriting_HandleBackedRecord_EmitsCleanly_InHandlesMode() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace SymEmit5144 {\n" +
                "    public record class ImportedRec(int X, string Name);\n" +
                "}\n",
            assemblyName: "SymEmit5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})

        // Verify both DataEqualityMemberModel and DataPrintMembersModel surface the handle-backed MetadataMethodSymbol.
        let mod_ = resolver.ImageSet!!.FindModule("SymEmit5144Lib")!!
        let importedRec = RequireType(mod_, "SymEmit5144.ImportedRec")
        let manualDerived = StructSymbol(
            name: "ManualDerived",
            fields: ImmutableArray[FieldSymbol].Empty,
            accessibility: Accessibility.Public,
            declaration: nil,
            packageName: "TestPkg",
            isData: true,
            isInline: false,
            isClass: true,
            primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
            isOpen: false,
            baseClass: nil,
            clrType: nil
        )
        manualDerived.SetImportedBaseType(importedRec)
        Assert.Same(importedRec, DataEqualityMemberModel.GetDirectBase(manualDerived, out _, out var eqMetaMethod))
        Assert.NotNull(eqMetaMethod)
        Assert.Equal("Equals", eqMetaMethod.Name)
        Assert.Same(importedRec, DataPrintMembersModel.GetBase(manualDerived, out _, out var pmMetaMethod))
        Assert.NotNull(pmMetaMethod)
        Assert.Equal("PrintMembers", pmMetaMethod.Name)

        // End-to-end compile & emit of a G# data class inheriting a handle-backed C# record in handles mode.
        let tree = SyntaxTree.Parse(`package EmitData5144
import SymEmit5144
public data class DerivedRec(Z int32) : ImportedRec(Z, "hi") {}
`)
        let compilation = Compilation(resolver, tree)
        using let peStream = MemoryStream()
        let emitResult = compilation.Emit(peStream)
        Assert.True(
            emitResult.Success,
            "Expected clean emit in handles mode, got: " + string.Join(
                "; ",
                emitResult.Diagnostics.Select((d Diagnostic) -> d.ToString())
            )
        )
        Assert.True(peStream.Length > 0)
    }

    @Fact
    func Round1_Findings3And4_FixedArrayAbi_RejectsAbsentMvidSpoof_And_Bounds22CarrierBranchDag() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" + "namespace Dag5144 {\n" + "    public class Alpha {}\n" + "}\n",
            assemblyName: "Dag5144Lib"
        )
        let spoofDir = Path.Combine(Path.GetDirectoryName(fixture.AssemblyPath)!!, "absent-mvid-spoof")
        Directory.CreateDirectory(spoofDir)
        let spoofValuesPath = Path.Combine(spoofDir, "Gsharp.Runtime.Values.dll")
        EmitAbsentMvidFixedArraySpoofAssembly(spoofValuesPath)

        let valuesPath = typeof(Gsharp.Values.Slice[_]).Assembly.Location
        let abi = FixedArrayAbi(typeof(Gsharp.Values.Slice[_]).Assembly)

        using let mode = MetadataModel.Override(MetadataModelMode.Handles)

        // Finding 3: absent MVID (Guid.Empty) with matching assembly name/version/carrier name MUST be rejected!
        using let spoofResolver = ReferenceResolver.WithReferences([]string{spoofValuesPath})
        let spoofSet = spoofResolver.ImageSet!!
        let spoofMod = spoofSet.FindModule(NativeSliceTypes.AssemblyName)!!
        Assert.Equal(Guid.Empty, MetadataTypeSymbolQueries.TryGetModuleMvid(spoofMod))
        let spoofLeafDef = RequireType(spoofMod, "Gsharp.Values.FixedArrays.V1.Leaf`1")
        let spoofCtx = CompilationImportContext(spoofSet)
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                spoofSet,
                spoofLeafDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var spoofLeafInt,
                spoofCtx
            )
        )
        Assert.Throws[InvalidDataException](() -> abi.ValidateSignature(spoofLeafInt))

        // Finding 4: 22-level shared Branch<E[n-1], Leaf<E[n-1]>, Leaf<E[n-1]>> DAG validates in bounded linear time!
        using let resolver = ReferenceResolver.WithReferences([]string{valuesPath, fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let valuesMod = set.FindModule(NativeSliceTypes.AssemblyName)!!
        let userMod = set.FindModule("Dag5144Lib")!!
        let alpha = RequireType(userMod, "Dag5144.Alpha")
        let leafDef = RequireType(valuesMod, "Gsharp.Values.FixedArrays.V1.Leaf`1")
        let branchDef = RequireType(valuesMod, "Gsharp.Values.FixedArrays.V1.Branch`3")
        let ctx = CompilationImportContext(set)

        var carrier TypeSymbol = alpha
        for var i = 0; i < 22; i++ {
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    leafDef,
                    ImmutableArray.Create[TypeSymbol](carrier),
                    out var leafC,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    branchDef,
                    ImmutableArray.Create[TypeSymbol](carrier, leafC, leafC),
                    out var branchC,
                    ctx
                )
            )
            carrier = branchC
        }
        // ADR-0238: an exponential walk of the shared DAG never finishes; the guard stops it.
        CompilerEventRecorder.RunWithinHangGuard(
            "22-level shared Branch DAG validation",
            () -> {
                abi.ValidateSignature(carrier)
            }
        )
    }

    @Fact
    func Round1_Findings5And7_ModifierSubstitutionOwnership_And_HandleBackedNullabilityAnnotatedArgs() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" + "namespace Mod5144 {\n" + "    public class Marker<T> {}\n" + "}\n",
            assemblyName: "Mod5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod_ = set.FindModule("Mod5144Lib")!!
        let markerDef = RequireType(mod_, "Mod5144.Marker`1")
        let tp = markerDef.TypeParameters[0]
        let sourceStruct = StructSymbol(
            name: "SourceArg5144",
            fields: ImmutableArray[FieldSymbol].Empty,
            accessibility: Accessibility.Public,
            declaration: nil,
            packageName: "TestPkg",
            isData: false,
            isInline: false,
            isClass: false,
            primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
            isOpen: false,
            baseClass: nil,
            clrType: nil
        )
        let ctx = CompilationImportContext(set)

        // Finding 5: `int modopt(Marker<T>)` substituted with `T -> SourceArg5144` has consumer-independent
        // unmodified `int32` but compilation-owned modifier `Marker<SourceArg5144>`; MUST NOT throw EnsureSetOwned!
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                markerDef,
                ImmutableArray.Create[TypeSymbol](tp),
                out var markerOfTp,
                ctx
            )
        )
        let modified = set.GetModified(
            TypeSymbol.Int32,
            ImmutableArray.Create(MetadataCustomModifier(markerOfTp, isRequired: false))
        )
        let substCallback = func (nested TypeSymbol) TypeSymbol {
            if object.ReferenceEquals(nested, tp) {
                return sourceStruct
            }
            if MetadataTypeSymbolQueries.TrySubstituteMetadataCompositeType(
                nested,
                (inner TypeSymbol) -> if object.ReferenceEquals(inner, tp) {
                    cast[TypeSymbol](sourceStruct)
                } else {
                    inner
                },
                out var sub
            ) {
                return sub
            }
            return nested
        }
        Assert.True(
            MetadataTypeSymbolQueries.TrySubstituteMetadataCompositeType(modified, substCallback, out var rebuilt)
        )
        let rebuiltMod = Assert.IsType[MetadataModifiedTypeSymbol](rebuilt)
        Assert.True(rebuiltMod.IsCompilationOwned)
        Assert.Same(TypeSymbol.Int32, rebuiltMod.Unmodified)
        let rebuiltMarker = Assert.IsType[ConstructedMetadataTypeSymbol](rebuiltMod.Modifiers[0].Type)
        Assert.Same(sourceStruct, rebuiltMarker.TypeArguments[0])

        // Finding 7: `NullabilityAnnotatedTypeSymbol` over handle-backed `List[string]` with `[1, 2]`
        // MUST decode `string?` from both `GetTypeArgumentSymbol(0)` and `GetAnnotatedElementPositions()`!
        let listDef = RequireCoreLibType(set, "System.Collections.Generic.List`1")
        let kvpDef = RequireCoreLibType(set, "System.Collections.Generic.KeyValuePair`2")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out var listOfString,
                ctx
            )
        )
        let annotatedList = NullabilityAnnotatedTypeSymbol(listOfString, ImmutableArray.Create[uint8](1, 2))
        let arg0 = annotatedList.GetTypeArgumentSymbol(0)
        Assert.True(arg0.IsStatedNullable)
        Assert.True(arg0.TryGetStatedNullableUnderlying(out var arg0Underlying))
        Assert.Same(TypeSymbol.String, arg0Underlying)
        let positions = annotatedList.GetAnnotatedElementPositions()
        Assert.Equal(1, positions.Length)
        Assert.True(positions[0].IsStatedNullable)

        // Nested value-type generic `List[KeyValuePair[string, string]]` with `[1, 0, 1, 2]` must NOT wrap
        // `KeyValuePair` in `PlatformTypeSymbol`, while still preserving `string?` at arg 1!
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                kvpDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.String),
                out var kvpSS,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](kvpSS),
                out var listOfKvp,
                ctx
            )
        )
        let annotatedListKvp = NullabilityAnnotatedTypeSymbol(listOfKvp, ImmutableArray.Create[uint8](1, 0, 1, 2))
        let kvpElem = annotatedListKvp.GetTypeArgumentSymbol(0)
        Assert.NotEqual(ReferenceNullabilityKind.Platform, kvpElem.ReferenceNullability)
        Assert.False(kvpElem.IsStatedNullable)
        Assert.True(kvpElem.TryGetAnnotatedTypeArgument(0, out var kvpKey))
        Assert.False(kvpKey.IsStatedNullable)
        Assert.True(kvpElem.TryGetAnnotatedTypeArgument(1, out var kvpVal))
        Assert.True(kvpVal.IsStatedNullable)
    }

    // -------------------------------------------------------------------------
    // 7. Round-2 Copilot review regressions (Findings 1–8)
    // -------------------------------------------------------------------------

    @Fact
    func Round2_Finding1_GenericRecord_EqualsOverload_RequiresOwnTypeParameters_NotClosedInstantiation() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace GenRec5144 {\n" +
                "    public record class GenRec<T>(T Val) {\n" +
                "        public virtual bool Equals(GenRec<int>? other) => false;\n" +
                "    }\n" +
                "    public class Holder {\n" +
                "        public GenRec<string> StrRec => null!;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "GenRec5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("GenRec5144Lib")!!
        let holder = RequireType(mod_, "GenRec5144.Holder")
        let strRec = holder.GetProperties("StrRec")[0].Signature.ReturnType
        let genRecDef = RequireType(mod_, "GenRec5144.GenRec`1")

        let derived = StructSymbol(
            name: "DerivedGenRec",
            fields: ImmutableArray[FieldSymbol].Empty,
            accessibility: Accessibility.Public,
            declaration: nil,
            packageName: "TestPkg",
            isData: true,
            isInline: false,
            isClass: true,
            primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
            isOpen: false,
            baseClass: nil,
            clrType: nil
        )
        derived.SetImportedBaseType(strRec)

        Assert.Same(strRec, DataEqualityMemberModel.GetDirectBase(derived, out _, out var eqMeta))
        Assert.NotNull(eqMeta)
        let paramBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(eqMeta.Signature.Parameters[0].Type)
        let paramCon = Assert.IsType[ConstructedMetadataTypeSymbol](paramBare)
        // Must pick `Equals(GenRec<T>)`, NOT the earlier `Equals(GenRec<int>)` overload!
        Assert.Same(genRecDef.TypeParameters[0], paramCon.TypeArguments[0])

        let created = DataEqualityMemberModel.Create(derived, strRec, isOverride: true, nil, eqMeta)
        let createdParamBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(created.Parameters[0].Type)
        let createdParamCon = Assert.IsType[ConstructedMetadataTypeSymbol](createdParamBare)
        Assert.Same(TypeSymbol.String, createdParamCon.TypeArguments[0])
    }

    @Fact
    func Round2_Finding2_NativeProtocolMetadata_RejectsForgedUnsignedAssemblyMetadataAndFeatureAttributes() {
        using let anchor = CSharpFixture("namespace Anchor5144 { public class X {} }", assemblyName: "Anchor5144")
        let dir = Path.Combine(Path.GetDirectoryName(anchor.AssemblyPath)!!, "forged-proto")
        Directory.CreateDirectory(dir)
        let forgedDll = Path.Combine(dir, "ForgedProto5144Lib.dll")
        EmitForgedNativeProtocolAssembly(forgedDll, "ForgedProto5144Lib")

        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{forgedDll})
        let mod_ = resolver.ImageSet!!.FindModule("ForgedProto5144Lib")!!
        let forgedManifest = RequireType(mod_, "ForgedProto5144.IForgedManifestProto")
        let forgedFeature = RequireType(mod_, "ForgedProto5144.IForgedFeatureProto")

        Assert.False(NativeProtocolMetadata.IsProtocol(forgedManifest))
        Assert.False(NativeProtocolMetadata.HasFeatureMarker(forgedFeature))
        Assert.False(NativeProtocolMetadata.IsProtocol(forgedFeature))
    }

    @Fact
    func Round2_Finding3_DataClass_Reusing_HandleBackedPositionalProperty_EmitsDeconstructCleanly() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace ReuseEmit5144 {\n" +
                "    public record class ImportedRec(int X, string Name);\n" +
                "}\n",
            assemblyName: "ReuseEmit5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let tree = SyntaxTree.Parse(`package ReuseDataEmit5144
import ReuseEmit5144
public data class DerivedReuse(X int32, Extra string) : ImportedRec(X, Extra) {}
`)
        let compilation = Compilation(resolver, tree)
        using let peStream = MemoryStream()
        let emitResult = compilation.Emit(peStream)
        Assert.True(
            emitResult.Success,
            "Expected clean emit for reused handle-backed positional property + Deconstruct, got: " + string.Join(
                "; ",
                emitResult.Diagnostics.Select((d Diagnostic) -> d.ToString())
            )
        )
        Assert.True(peStream.Length > 0)
    }

    @Fact
    func Round2_Findings4And5_FixedArrayAbi_RejectsAnnotatedContradictoryNullability_And_DistinctSourceClasses() {
        let valuesPath = typeof(Gsharp.Values.Slice[_]).Assembly.Location
        let abi = FixedArrayAbi(typeof(Gsharp.Values.Slice[_]).Assembly)

        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{valuesPath})
        let set = resolver.ImageSet!!
        let valuesMod = set.FindModule(NativeSliceTypes.AssemblyName)!!
        let leafDef = RequireType(valuesMod, "Gsharp.Values.FixedArrays.V1.Leaf`1")
        let branchDef = RequireType(valuesMod, "Gsharp.Values.FixedArrays.V1.Branch`3")
        let ctx = CompilationImportContext(set)

        // Finding 4: lazy NullabilityAnnotatedTypeSymbol `[0, 1, 0, 1, 0, 2]` on `Branch<string, Leaf<string>, Leaf<string>>`
        // carries a contradictory nullable element on the right leaf and MUST throw InvalidDataException!
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                leafDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out var leafStr,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                branchDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String, leafStr, leafStr),
                out var branchStr,
                ctx
            )
        )
        let contradictoryAnnotated = NullabilityAnnotatedTypeSymbol(
            branchStr,
            ImmutableArray.CreateRange([]uint8{0, 1, 0, 1, 0, 2})
        )
        Assert.Throws[InvalidDataException](() -> abi.ValidateSignature(contradictoryAnnotated))

        let consistentAnnotated = NullabilityAnnotatedTypeSymbol(
            branchStr,
            ImmutableArray.CreateRange([]uint8{0, 1, 0, 1, 0, 1})
        )
        abi.ValidateSignature(consistentAnnotated)

        // Finding 5: compilation-owned `Branch<SourceA, Leaf<SourceB>, Leaf<SourceB>>` with two distinct source classes
        // (both `ClrType == nil` and no `ReferenceImageSet`) MUST throw InvalidDataException!
        let sourceA = StructSymbol(
            name: "SourceA5144",
            fields: ImmutableArray[FieldSymbol].Empty,
            accessibility: Accessibility.Public,
            declaration: nil,
            packageName: "TestPkg",
            isData: false,
            isInline: false,
            isClass: true,
            primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
            isOpen: false,
            baseClass: nil,
            clrType: nil
        )
        let sourceB = StructSymbol(
            name: "SourceB5144",
            fields: ImmutableArray[FieldSymbol].Empty,
            accessibility: Accessibility.Public,
            declaration: nil,
            packageName: "TestPkg",
            isData: false,
            isInline: false,
            isClass: true,
            primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
            isOpen: false,
            baseClass: nil,
            clrType: nil
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                leafDef,
                ImmutableArray.Create[TypeSymbol](sourceA),
                out var leafA,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                leafDef,
                ImmutableArray.Create[TypeSymbol](sourceB),
                out var leafB,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                branchDef,
                ImmutableArray.Create[TypeSymbol](sourceA, leafB, leafB),
                out var distinctSourceBranch,
                ctx
            )
        )
        Assert.Throws[InvalidDataException](() -> abi.ValidateSignature(distinctSourceBranch))

        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                branchDef,
                ImmutableArray.Create[TypeSymbol](sourceA, leafA, leafA),
                out var sameSourceBranch,
                ctx
            )
        )
        abi.ValidateSignature(sameSourceBranch)
    }

    @Fact
    func Round2_Findings6And7And8_ProxyAccessibility_ElementPositions_And_EmbeddedIsExternalInit() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System.Collections.Generic;\n" +
                "namespace System.Runtime.CompilerServices {\n" +
                "    internal static class IsExternalInit {}\n" +
                "}\n" +
                "namespace R2Props5144 {\n" +
                "    public class GrandBase {\n" +
                "        protected int ProtectedGrandProp { get; }\n" +
                "        public int EmbeddedInitProp { get; init; }\n" +
                "        public string[] NonNullItems { get; } = System.Array.Empty<string>();\n" +
                "        public string?[] NullableItems { get; } = System.Array.Empty<string?>();\n" +
                "        public List<string> NonNullList { get; } = new List<string>();\n" +
                "        public List<string?> NullableList { get; } = new List<string?>();\n" +
                "    }\n" +
                "    public class MidBase : GrandBase {}\n" +
                "}\n",
            assemblyName: "R2Props5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod_ = set.FindModule("R2Props5144Lib")!!
        let grandBase = RequireType(mod_, "R2Props5144.GrandBase")
        let midBase = RequireType(mod_, "R2Props5144.MidBase")

        let derived = StructSymbol(
            name: "DerivedR2",
            fields: ImmutableArray[FieldSymbol].Empty,
            accessibility: Accessibility.Public,
            declaration: nil,
            packageName: "TestPkg",
            isData: true,
            isInline: false,
            isClass: true,
            primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
            isOpen: false,
            baseClass: nil,
            clrType: nil
        )
        derived.SetImportedBaseType(midBase)

        let unrelated = StructSymbol(
            name: "UnrelatedR2",
            fields: ImmutableArray[FieldSymbol].Empty,
            accessibility: Accessibility.Public,
            declaration: nil,
            packageName: "TestPkg",
            isData: false,
            isInline: false,
            isClass: true,
            primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
            isOpen: false,
            baseClass: nil,
            clrType: nil
        )

        // Finding 6: ResolveInheritedPropertyOwner proxy for protected property on GrandBase MUST be
        // accessible from DerivedR2 and inaccessible from UnrelatedR2!
        Assert.True(
            TypeMemberModel.ResolveInheritedDataPositionalProperty(
                derived,
                ParameterSymbol("ProtectedGrandProp", TypeSymbol.Int32),
                resolver,
                out var protProp,
                out _
            )
        )
        let proxyOwner = TypeMemberModel.ResolveInheritedPropertyOwner(derived, protProp)
        Assert.True(AccessibilityChecker.IsAccessibleFromType(Accessibility.Protected, proxyOwner, derived))
        Assert.False(AccessibilityChecker.IsAccessibleFromType(Accessibility.Protected, proxyOwner, unrelated))

        // Finding 8: netstandard2.0-style embedded `IsExternalInit` polyfill MUST still be recognized as init-only!
        Assert.True(
            TypeMemberModel.ResolveInheritedDataPositionalProperty(
                derived,
                ParameterSymbol("EmbeddedInitProp", TypeSymbol.Int32),
                resolver,
                out var polyInitProp,
                out _
            )
        )
        Assert.True(polyInitProp.IsInitOnly)

        // Finding 7: `GetElementPositions()` on handle-backed `MetadataArrayTypeSymbol` and `ConstructedMetadataTypeSymbol`
        // enables `PositionalTypeSatisfiedByInheritedGetter` for `string[]` vs `[]string` and nested generic nullability!
        let ctx = CompilationImportContext(set)
        let nonNullArrType = MetadataNullability.ApplyPropertyType(
            grandBase.GetProperties("NonNullItems")[0],
            ImmutableArray[TypeSymbol].Empty,
            ctx
        )
        let nullableArrType = MetadataNullability.ApplyPropertyType(
            grandBase.GetProperties("NullableItems")[0],
            ImmutableArray[TypeSymbol].Empty,
            ctx
        )
        let nonNullListType = MetadataNullability.ApplyPropertyType(
            grandBase.GetProperties("NonNullList")[0],
            ImmutableArray[TypeSymbol].Empty,
            ctx
        )
        let nullableListType = MetadataNullability.ApplyPropertyType(
            grandBase.GetProperties("NullableList")[0],
            ImmutableArray[TypeSymbol].Empty,
            ctx
        )

        Assert.Equal(1, nonNullArrType.GetElementPositions().Length)
        Assert.Equal(1, nonNullListType.GetElementPositions().Length)
        Assert.True(
            TypeMemberModel.PositionalTypeSatisfiedByInheritedGetter(
                nonNullArrType,
                SliceTypeSymbol.Get(TypeSymbol.String)
            )
        )
        Assert.False(
            TypeMemberModel.PositionalTypeSatisfiedByInheritedGetter(
                nullableArrType,
                SliceTypeSymbol.Get(TypeSymbol.String)
            )
        )
        Assert.True(TypeMemberModel.PositionalTypeSatisfiedByInheritedGetter(nonNullListType, nonNullListType))
        Assert.False(TypeMemberModel.PositionalTypeSatisfiedByInheritedGetter(nullableListType, nonNullListType))
        Assert.True(TypeMemberModel.PositionalTypeSatisfiedByInheritedGetter(nullableListType, nullableListType))
    }

    // -------------------------------------------------------------------------
    // 8. Round-3 Copilot review regressions (Findings 1–5)
    // -------------------------------------------------------------------------

    @Fact
    func Round3_Finding1_UnsignedRootObjectSpoofAssembly_RejectedByBothMetadataAndReflectionHelpers() {
        using let anchor = CSharpFixture(
            "namespace RootAnchor5144 { public class A {} }",
            assemblyName: "RootAnchor5144"
        )
        let dir = Path.Combine(Path.GetDirectoryName(anchor.AssemblyPath)!!, "root-object-spoof")
        Directory.CreateDirectory(dir)
        let fakeCoreDll = Path.Combine(dir, "FakeCoreLib5144.dll")
        EmitUnsignedRootObjectSpoofAssembly(fakeCoreDll, "FakeCoreLib5144")

        // Handle-backed mode: fake corelib has IsCoreLibrary == true (base-less System.Object), yet MUST be rejected!
        {
            using let mode = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{fakeCoreDll})
            let set = resolver.ImageSet!!
            let fakeMod = set.FindModule("FakeCoreLib5144")!!
            Assert.True(fakeMod.IsCoreLibrary)
            Assert.False(MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclModule(fakeMod))

            let fakeTask = RequireType(fakeMod, "System.Threading.Tasks.Task")
            let fakeEnumDef = RequireType(fakeMod, "System.Collections.Generic.IEnumerable`1")
            let ctx = CompilationImportContext(set)
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    fakeEnumDef,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                    out var fakeEnumInt,
                    ctx
                )
            )
            Assert.False(AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(fakeTask, out _, out _))
            Assert.False(SequenceTypeSymbol.TryGetEnumerableInterfaceShape(fakeEnumInt, out _, out _))
        }

        // Legacy reflection mode: MetadataTypeKeys.IsCoreLibrary == true, yet IsAuthenticatedCoreOrBclAssembly MUST reject!
        {
            using let mode = MetadataModel.Override(MetadataModelMode.Mlc)
            using let resolver = ReferenceResolver.WithReferences([]string{fakeCoreDll})
            let fakeAsm = resolver.Assemblies.Single(
                (a Assembly) -> string.Equals(a.GetName().Name, "FakeCoreLib5144", StringComparison.Ordinal)
            )
            Assert.True(MetadataTypeKeys.IsCoreLibrary(fakeAsm))
            Assert.False(MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclAssembly(fakeAsm))
            let fakeEnumOpen = fakeAsm.GetType("System.Collections.Generic.IEnumerable`1", throwOnError: true)!!
            let fakeEnumClosed = fakeEnumOpen.MakeGenericType(resolver.MapClrTypeToReferences(typeof(int32)))
            let fakeEnumSym = ImportedTypeSymbol.GetConstructed(
                fakeEnumClosed,
                fakeEnumOpen,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
            )
            Assert.False(SequenceTypeSymbol.TryGetEnumerableInterfaceShape(fakeEnumSym, out _, out _))
        }
    }

    @Fact
    func Round3_Finding2_StructAndInterfaceSubstitution_Memoizes30LevelSharedMetadataDag() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" + "namespace SubDag5144 {\n" + "    public class Pair<T1, T2> {}\n" + "}\n",
            assemblyName: "SubDag5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod_ = set.FindModule("SubDag5144Lib")!!
        let pairDef = RequireType(mod_, "SubDag5144.Pair`2")
        let ctx = CompilationImportContext(set)

        let tp = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, default(TypeParameterVariance))
        var dag TypeSymbol = tp
        for var level = 0; level < 30; level++ {
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    pairDef,
                    ImmutableArray.Create[TypeSymbol](dag, dag),
                    out var nextNode,
                    ctx
                )
            )
            dag = nextNode
        }

        let hostStruct = StructSymbol(
            name: "HostStruct5144",
            fields: ImmutableArray.Create(FieldSymbol("DagField", dag, Accessibility.Public, isReadOnly: true)),
            accessibility: Accessibility.Public,
            declaration: nil,
            packageName: "TestPkg",
            isData: false,
            isInline: false,
            isClass: true,
            primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
            isOpen: false,
            baseClass: nil,
            clrType: nil
        )
        hostStruct.SetTypeParameters(ImmutableArray.Create(tp))

        let ifaceTree = SyntaxTree.Parse("package TestPkg\npublic interface IHost5144[T] {}\n")
        let ifaceDecl = ifaceTree.Root.Members.OfType[InterfaceDeclarationSyntax]().Single()
        let hostInterface = InterfaceSymbol("IHost5144", Accessibility.Public, ifaceDecl, "TestPkg")
        hostInterface.SetTypeParameters(ImmutableArray.Create(tp))
        hostInterface.SetMethods(
            ImmutableArray.Create(
                FunctionSymbol("GetDag", ImmutableArray[ParameterSymbol].Empty, dag, declaration: nil, $package: nil)
            )
        )

        // ADR-0238: an exponential walk of the 2^30-leaf DAG never finishes; the guard stops it.
        CompilerEventRecorder.RunWithinHangGuard(
            "30-level DAG substitution through StructSymbol and InterfaceSymbol",
            () -> {
                let closedStruct = StructSymbol.Construct(
                    hostStruct,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
                )
                let substFieldType = closedStruct.Fields[0].Type
                let closedInterface = InterfaceSymbol.Construct(
                    hostInterface,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
                )
                let substMethodRet = closedInterface.Methods[0].Type

                // Walk left spine 30 levels down to verify `T -> int32` substitution actually ran to the leaf!
                var structLeaf = substFieldType
                var ifaceLeaf = substMethodRet
                for var level = 0; level < 30; level++ {
                    structLeaf = Assert.IsType[ConstructedMetadataTypeSymbol](structLeaf).TypeArguments[0]
                    ifaceLeaf = Assert.IsType[ConstructedMetadataTypeSymbol](ifaceLeaf).TypeArguments[0]
                }
                Assert.Same(TypeSymbol.Int32, structLeaf)
                Assert.Same(TypeSymbol.Int32, ifaceLeaf)
            }
        )
    }

    @Fact
    func Round3_Finding3_FixedArrayAbi_AcceptsHandleBackedLeafOfNullableLeaf() {
        let valuesPath = typeof(Gsharp.Values.Slice[_]).Assembly.Location
        let abi = FixedArrayAbi(typeof(Gsharp.Values.Slice[_]).Assembly)

        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{valuesPath})
        let set = resolver.ImageSet!!
        let valuesMod = set.FindModule(NativeSliceTypes.AssemblyName)!!
        let leafDef = RequireType(valuesMod, "Gsharp.Values.FixedArrays.V1.Leaf`1")
        let branchDef = RequireType(valuesMod, "Gsharp.Values.FixedArrays.V1.Branch`3")
        let nullableDef = RequireCoreLibType(set, "System.Nullable`1")
        let ctx = CompilationImportContext(set)

        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                leafDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var leafInt,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                nullableDef,
                ImmutableArray.Create[TypeSymbol](leafInt),
                out var metaNullableLeafInt,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                leafDef,
                ImmutableArray.Create[TypeSymbol](metaNullableLeafInt),
                out var leafOfMetaNullableLeaf,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                leafDef,
                ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(leafInt)),
                out var leafOfSymNullableLeaf,
                ctx
            )
        )
        abi.ValidateSignature(leafOfMetaNullableLeaf)
        abi.ValidateSignature(leafOfSymNullableLeaf)

        // Invalid nested carrier inside Nullable<...> MUST still be rejected during signature traversal!
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                leafDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out var leafStr,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                branchDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, leafInt, leafStr),
                out var badBranch,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                nullableDef,
                ImmutableArray.Create[TypeSymbol](badBranch),
                out var nullableBadBranch,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                leafDef,
                ImmutableArray.Create[TypeSymbol](nullableBadBranch),
                out var leafOfNullableBadBranch,
                ctx
            )
        )
        Assert.Throws[InvalidDataException](() -> abi.ValidateSignature(leafOfNullableBadBranch))
    }

    @Fact
    func Round3_Finding4_InheritedMetadataTupleProperty_PreservesElementNames_And_RefReadOnlyModifiers() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace TupleProp5144 {\n" +
                "    public class TupleBase {\n" +
                "        public (int Left, int Right) PairProp { get; }\n" +
                "        private readonly (int A, int B) _ro = (1, 2);\n" +
                "        public ref readonly (int A, int B) RefRoPairProp => ref _ro;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "TupleProp5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("TupleProp5144Lib")!!
        let tupleBase = RequireType(mod_, "TupleProp5144.TupleBase")

        let derived = StructSymbol(
            name: "DerivedTupleData",
            fields: ImmutableArray[FieldSymbol].Empty,
            accessibility: Accessibility.Public,
            declaration: nil,
            packageName: "TestPkg",
            isData: true,
            isInline: false,
            isClass: true,
            primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
            isOpen: false,
            baseClass: nil,
            clrType: nil
        )
        derived.SetImportedBaseType(tupleBase)

        let intPair = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.Int32))
        Assert.True(
            TypeMemberModel.ResolveInheritedDataPositionalProperty(
                derived,
                ParameterSymbol("PairProp", intPair),
                resolver,
                out var reusedPair,
                out _
            )
        )
        let pairTuple = Assert.IsType[TupleTypeSymbol](reusedPair.Type)
        Assert.True(pairTuple.HasNames)
        Assert.Equal("Left", pairTuple.ElementNames[0])
        Assert.Equal("Right", pairTuple.ElementNames[1])

        Assert.True(
            TypeMemberModel.ResolveInheritedDataPositionalProperty(
                derived,
                ParameterSymbol("RefRoPairProp", intPair),
                resolver,
                out var reusedRoPair,
                out _
            )
        )
        Assert.Equal(RefKind.RefReadOnly, reusedRoPair.ReturnRefKind)
        let roPairTuple = Assert.IsType[TupleTypeSymbol](reusedRoPair.Type)
        Assert.True(roPairTuple.HasNames)
        Assert.Equal("A", roPairTuple.ElementNames[0])
        Assert.Equal("B", roPairTuple.ElementNames[1])
    }

    @Fact
    func Round3_Finding5_AnnotatedNineElementMetadataTuple_FlattensAllNinePositions() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.Default()
        let set = resolver.ImageSet!!
        let vt2Def = RequireCoreLibType(set, "System.ValueTuple`2")
        let vt8Def = RequireCoreLibType(set, "System.ValueTuple`8")
        let ctx = CompilationImportContext(set)

        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                vt2Def,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.String),
                out var rest2,
                ctx
            )
        )
        let eightArgs = ImmutableArray.CreateRange(
            []TypeSymbol{
                TypeSymbol.String,
                TypeSymbol.String,
                TypeSymbol.String,
                TypeSymbol.String,
                TypeSymbol.String,
                TypeSymbol.String,
                TypeSymbol.String,
                rest2
            }
        )
        Assert.True(MetadataTypeSubstitution.TryConstruct(set, vt8Def, eightArgs, out var rawNine, ctx))

        // Flags: [0(vt8), 1, 2, 1, 2, 1, 2, 1, 0(vt2), 2, 1] -> 9 positions with exact alternating nullability!
        let annotatedNine = NullabilityAnnotatedTypeSymbol(
            rawNine,
            ImmutableArray.CreateRange([]uint8{0, 1, 2, 1, 2, 1, 2, 1, 0, 2, 1})
        )
        let positions = annotatedNine.GetElementPositions()
        Assert.Equal(9, positions.Length)
        Assert.False(positions[0].IsStatedNullable)
        Assert.True(positions[1].IsStatedNullable)
        Assert.False(positions[6].IsStatedNullable)
        Assert.True(positions[7].IsStatedNullable)
        Assert.False(positions[8].IsStatedNullable)

        let nullableStr = NullableTypeSymbol.Get(TypeSymbol.String)
        let matchingFlatTuple = TupleTypeSymbol.Get(
            ImmutableArray.CreateRange(
                []TypeSymbol{
                    TypeSymbol.String,
                    nullableStr,
                    TypeSymbol.String,
                    nullableStr,
                    TypeSymbol.String,
                    nullableStr,
                    TypeSymbol.String,
                    nullableStr,
                    TypeSymbol.String
                }
            )
        )
        let mismatchedFlatTuple = TupleTypeSymbol.Get(
            ImmutableArray.CreateRange(
                []TypeSymbol{
                    TypeSymbol.String,
                    nullableStr,
                    TypeSymbol.String,
                    nullableStr,
                    TypeSymbol.String,
                    nullableStr,
                    TypeSymbol.String,
                    TypeSymbol.String,
                    TypeSymbol.String
                }
            )
        )
        Assert.True(TypeMemberModel.PositionalTypeSatisfiedByInheritedGetter(annotatedNine, matchingFlatTuple))
        Assert.False(TypeMemberModel.PositionalTypeSatisfiedByInheritedGetter(annotatedNine, mismatchedFlatTuple))
    }

    // -------------------------------------------------------------------------
    // 9. Round-4 Copilot review regressions (Findings 1–4)
    // -------------------------------------------------------------------------

    @Fact
    func Round4_Finding1_ImportedClassSymbol_ThreadsActiveReferences_ForHandleBackedExternalBaseOverload() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace OverloadBase5144 {\n" +
                "    public class ExternalBase {}\n" +
                "    public static class Picker {\n" +
                "        public static int Pick(object x) => 1;\n" +
                "        public static string Pick(ExternalBase x) => \"specific\";\n" +
                "    }\n" +
                "}\n",
            assemblyName: "OverloadBase5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("OverloadBase5144Lib")!!
        let externalBaseMeta = RequireType(mod_, "OverloadBase5144.ExternalBase")
        Assert.Null(externalBaseMeta.ClrType)

        let derived = StructSymbol(
            name: "DerivedFromExternal5144",
            fields: ImmutableArray[FieldSymbol].Empty,
            accessibility: Accessibility.Public,
            declaration: nil,
            packageName: "TestPkg",
            isData: false,
            isInline: false,
            isClass: true,
            primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
            isOpen: false,
            baseClass: nil,
            clrType: nil
        )
        derived.SetImportedBaseType(externalBaseMeta)

        Assert.True(resolver.TryResolveType("OverloadBase5144.Picker", out var pickerClr))
        let pickerClass = ImportedClassSymbol(pickerClr, declaration: nil, references: resolver)
        let argVar = LocalVariableSymbol("d", isReadOnly: true, derived)
        let callTree = SyntaxTree.Parse("package TestPkg\nfunc Main() { _ = Picker.Pick(d) }\n")
        let callSyntax = callTree.Root.DescendantNodes().OfType[CallExpressionSyntax]().Single()
        Assert.True(
            pickerClass.TryLookupFunction(
                "Pick",
                callSyntax,
                ImmutableArray.Create[BoundExpression](BoundVariableExpression(nil, argVar)),
                out var resolvedFn,
                out _,
                out var isAmb,
                out _,
                out _
            )
        )
        Assert.False(isAmb)
        // Must pick `Pick(ExternalBase) -> string` over `Pick(object) -> int` using active `References`!
        Assert.Equal("System.String", resolvedFn.Method.ReturnType.FullName)
        Assert.Equal("OverloadBase5144.ExternalBase", resolvedFn.Method.GetParameters()[0].ParameterType.FullName)
    }

    @Fact
    func Round4_Finding2_ManagedReferenceTypes_Borrow_SucceedsForHandleBackedManagedRefOverExternalType() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace ExtManagedRef5144 {\n" +
                "    public class ExternalPayload { public int Value; }\n" +
                "}\n",
            assemblyName: "ExtManagedRef5144Lib"
        )
        let valuesPath = typeof(Gsharp.Values.Slice[_]).Assembly.Location
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{valuesPath, fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let valuesMod = set.FindModule(NativeSliceTypes.AssemblyName)!!
        let extMod = set.FindModule("ExtManagedRef5144Lib")!!
        let extPayload = RequireType(extMod, "ExtManagedRef5144.ExternalPayload")
        let refDef = RequireType(valuesMod, "Gsharp.Values.ManagedRef`1")
        let ctx = CompilationImportContext(set)

        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                refDef,
                ImmutableArray.Create[TypeSymbol](extPayload),
                out var handleType,
                ctx
            )
        )
        Assert.Null(handleType.ClrType)

        let handleLocal = LocalVariableSymbol("h", isReadOnly: true, handleType)
        let handleExpr = BoundVariableExpression(nil, handleLocal)

        // Both resolver-threaded Borrow and fallback Borrow(handle, nil) must succeed without throwing!
        let borrowedWithResolver = Assert.IsType[BoundImportedInstanceCallExpression](
            ManagedReferenceTypes.Borrow(handleExpr, resolver)
        )
        Assert.Equal("Borrow", borrowedWithResolver.Method.Name)
        let retByRef = Assert.IsType[ByRefTypeSymbol](borrowedWithResolver.Type)
        Assert.Same(extPayload, retByRef.PointeeType)

        let borrowedWithoutResolver = Assert.IsType[BoundImportedInstanceCallExpression](
            ManagedReferenceTypes.Borrow(handleExpr)
        )
        Assert.Equal("Borrow", borrowedWithoutResolver.Method.Name)
        Assert.Same(extPayload, Assert.IsType[ByRefTypeSymbol](borrowedWithoutResolver.Type).PointeeType)
    }

    @Fact
    func Round4_Finding3_NullabilityAnnotatedTypeSymbol_30LevelSharedDag_ScalarAndMultiByte_CompletesLinearly() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" + "namespace AnnotDag5144 {\n" + "    public class Pair<T1, T2> {}\n" + "}\n",
            assemblyName: "AnnotDag5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod_ = set.FindModule("AnnotDag5144Lib")!!
        let pairDef = RequireType(mod_, "AnnotDag5144.Pair`2")
        let ctx = CompilationImportContext(set)

        var dag TypeSymbol = TypeSymbol.String
        for var level = 0; level < 30; level++ {
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    pairDef,
                    ImmutableArray.Create[TypeSymbol](dag, dag),
                    out var nextNode,
                    ctx
                )
            )
            dag = nextNode
        }

        // ADR-0238: an exponential walk of the 2^30-leaf DAG never finishes; the guard stops it.
        CompilerEventRecorder.RunWithinHangGuard(
            "NullabilityAnnotatedTypeSymbol over a 30-level shared DAG",
            () -> {
                // Scalar single-byte `[2]` annotation over 30-level shared DAG: must complete in O(1) without expanding!
                let scalarAnnotated = NullabilityAnnotatedTypeSymbol(dag, ImmutableArray.Create[uint8](2))
                let scalarArg0 = scalarAnnotated.GetTypeArgumentSymbol(0)
                Assert.True(scalarArg0.IsStatedNullable)
                let scalarPositions = scalarAnnotated.GetAnnotatedElementPositions()
                Assert.Equal(2, scalarPositions.Length)
                Assert.True(scalarPositions[0].IsStatedNullable)
                Assert.True(scalarPositions[1].IsStatedNullable)

                // Multi-byte `[1, 2, 1]` annotation over 30-level shared DAG: bounded memoized width counter must not blow up!
                let multiAnnotated = NullabilityAnnotatedTypeSymbol(dag, ImmutableArray.Create[uint8](1, 2, 1))
                let multiArg0 = multiAnnotated.GetTypeArgumentSymbol(0)
                Assert.True(multiArg0.IsStatedNullable)
                let multiPositions = multiAnnotated.GetAnnotatedElementPositions()
                Assert.Equal(2, multiPositions.Length)
            }
        )
    }

    @Fact
    func Round4_Finding4_SymbolSourceOrderComparer_DistinguishesManagedVsCdeclMetadataFunctionPointers() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace FnPtrOrder5144 {\n" +
                "    public unsafe class Host {\n" +
                "        public delegate*<int, void> ManagedPtr;\n" +
                "        public delegate* unmanaged[Cdecl]<int, void> CdeclPtr;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "FnPtrOrder5144Lib",
            allowUnsafe: true
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("FnPtrOrder5144Lib")!!
        let host = RequireType(mod_, "FnPtrOrder5144.Host")
        let managedPtr = host.GetFields("ManagedPtr")[0].FieldType
        let cdeclPtr = host.GetFields("CdeclPtr")[0].FieldType
        Assert.IsType[MetadataFunctionPointerTypeSymbol](managedPtr)
        Assert.IsType[MetadataFunctionPointerTypeSymbol](cdeclPtr)

        let fnManaged = FunctionSymbol(
            "Invoke",
            ImmutableArray.Create(ParameterSymbol("p", managedPtr)),
            TypeSymbol.Void,
            declaration: nil,
            $package: nil
        )
        let fnCdecl = FunctionSymbol(
            "Invoke",
            ImmutableArray.Create(ParameterSymbol("p", cdeclPtr)),
            TypeSymbol.Void,
            declaration: nil,
            $package: nil
        )
        let cmp = SymbolSourceOrderComparer.Instance.Compare(fnManaged, fnCdecl)
        Assert.NotEqual(0, cmp)
        Assert.Equal(-cmp, SymbolSourceOrderComparer.Instance.Compare(fnCdecl, fnManaged))
    }

    // -------------------------------------------------------------------------
    // 10. Round-5 Copilot review regressions (CountNullabilityWidthBounded parity)
    // -------------------------------------------------------------------------

    @Fact
    func Round5_Findings1To3_NullabilityAnnotatedTypeSymbol_CountsPointer_FnPtr_And_StructTypeParamPlaceholders() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace R5Width5144 {\n" +
                "    public class Triple<T1, T2, T3> {}\n" +
                "    public class Pair<T1, T2> {}\n" +
                "    public unsafe class Host<TStruct> where TStruct : struct {\n" +
                "        public int*[] IntPtrArray = null!;\n" +
                "        public delegate*<void>[] VoidFnPtrArray = null!;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "R5Width5144Lib",
            allowUnsafe: true
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod_ = set.FindModule("R5Width5144Lib")!!
        let tripleDef = RequireType(mod_, "R5Width5144.Triple`3")
        let pairDef = RequireType(mod_, "R5Width5144.Pair`2")
        let hostDef = RequireType(mod_, "R5Width5144.Host`1")
        let ctx = CompilationImportContext(set)

        let intPtrArray = hostDef.GetFields("IntPtrArray")[0].FieldType
        let voidFnPtrArray = hostDef.GetFields("VoidFnPtrArray")[0].FieldType
        let structTp = hostDef.TypeParameters[0]
        Assert.True(structTp.HasValueTypeConstraint)

        // Finding 1: Triple<int*[], string, string> with [1(Triple), 1(arr), 0(int*), 1(str), 2(str?)] -> arg 2 is string?
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                tripleDef,
                ImmutableArray.Create[TypeSymbol](intPtrArray, TypeSymbol.String, TypeSymbol.String),
                out var triplePtr,
                ctx
            )
        )
        let annotPtr = NullabilityAnnotatedTypeSymbol(triplePtr, ImmutableArray.CreateRange([]uint8{1, 1, 0, 1, 2}))
        Assert.False(annotPtr.GetTypeArgumentSymbol(1).IsStatedNullable)
        Assert.True(annotPtr.GetTypeArgumentSymbol(2).IsStatedNullable)
        let ptrPositions = annotPtr.GetAnnotatedElementPositions()
        Assert.Equal(3, ptrPositions.Length)
        Assert.False(ptrPositions[1].IsStatedNullable)
        Assert.True(ptrPositions[2].IsStatedNullable)

        // Finding 2: Triple<delegate*<void>[], string, string> with [1(Triple), 1(arr), 0(fnptr), 1(str), 2(str?)] -> arg 2 is string?
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                tripleDef,
                ImmutableArray.Create[TypeSymbol](voidFnPtrArray, TypeSymbol.String, TypeSymbol.String),
                out var tripleFnPtr,
                ctx
            )
        )
        let annotFnPtr = NullabilityAnnotatedTypeSymbol(tripleFnPtr, ImmutableArray.CreateRange([]uint8{1, 1, 0, 1, 2}))
        Assert.False(annotFnPtr.GetTypeArgumentSymbol(1).IsStatedNullable)
        Assert.True(annotFnPtr.GetTypeArgumentSymbol(2).IsStatedNullable)
        let fnPtrPositions = annotFnPtr.GetAnnotatedElementPositions()
        Assert.Equal(3, fnPtrPositions.Length)
        Assert.False(fnPtrPositions[1].IsStatedNullable)
        Assert.True(fnPtrPositions[2].IsStatedNullable)

        // Also verify source FunctionPointerTypeSymbol width counting matches MetadataFunctionPointerTypeSymbol!
        let srcFnPtr = FunctionPointerTypeSymbol.Get(
            System.Runtime.InteropServices.CallingConvention.Cdecl,
            ImmutableArray[TypeSymbol].Empty,
            TypeSymbol.Void
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                tripleDef,
                ImmutableArray.Create[TypeSymbol](SliceTypeSymbol.Get(srcFnPtr), TypeSymbol.String, TypeSymbol.String),
                out var tripleSrcFnPtr,
                ctx
            )
        )
        let annotSrcFnPtr = NullabilityAnnotatedTypeSymbol(
            tripleSrcFnPtr,
            ImmutableArray.CreateRange([]uint8{1, 1, 0, 1, 2})
        )
        Assert.False(annotSrcFnPtr.GetTypeArgumentSymbol(1).IsStatedNullable)
        Assert.True(annotSrcFnPtr.GetTypeArgumentSymbol(2).IsStatedNullable)

        // Finding 3: Pair<TStruct, string> (TStruct : struct) with [1(Pair), 0(TStruct), 2(str?)] -> arg 1 is string?
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                pairDef,
                ImmutableArray.Create[TypeSymbol](structTp, TypeSymbol.String),
                out var pairStructTp,
                ctx
            )
        )
        let annotStructTp = NullabilityAnnotatedTypeSymbol(pairStructTp, ImmutableArray.CreateRange([]uint8{1, 0, 2}))
        Assert.True(annotStructTp.GetTypeArgumentSymbol(1).IsStatedNullable)
        let structTpPositions = annotStructTp.GetAnnotatedElementPositions()
        Assert.Equal(2, structTpPositions.Length)
        Assert.True(structTpPositions[1].IsStatedNullable)
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private func EmitUnsignedRootObjectSpoofAssembly(outputPath string, assemblyName string) {
        let mb = MetadataBuilder()
        let _ = mb.AddModule(
            0,
            mb.GetOrAddString("$assemblyName.dll"),
            mb.GetOrAddGuid(Guid.NewGuid()),
            default(GuidHandle),
            default(GuidHandle)
        )
        // Unsigned (empty PublicKeyToken) assembly!
        let _ = mb.AddAssembly(
            mb.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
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
        // Base-less System.Object makes MetadataModule.IsCoreLibrary & MetadataTypeKeys.IsCoreLibrary return true!
        let objDef = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.BeforeFieldInit,
            mb.GetOrAddString("System"),
            mb.GetOrAddString("Object"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let _ = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.BeforeFieldInit,
            mb.GetOrAddString("System.Threading.Tasks"),
            mb.GetOrAddString("Task"),
            cast[EntityHandle](objDef),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let enumDef = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
            mb.GetOrAddString("System.Collections.Generic"),
            mb.GetOrAddString("IEnumerable`1"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let _ = mb.AddGenericParameter(
            cast[EntityHandle](enumDef),
            GenericParameterAttributes.Covariant,
            mb.GetOrAddString("T"),
            0
        )
        let peBuilder = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(mb), BlobBuilder())
        let peBlob = BlobBuilder()
        let _ = peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
    }

    private func EmitForgedNativeProtocolAssembly(outputPath string, assemblyName string) {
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
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let coreRef = mb.AddAssemblyReference(
            mb.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            mb.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let attrRef = mb.AddTypeReference(
            cast[EntityHandle](coreRef),
            mb.GetOrAddString("System"),
            mb.GetOrAddString("Attribute")
        )

        let asmMetaSig = BlobBuilder()
        BlobEncoder(asmMetaSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let cfrSig = BlobBuilder()
        BlobEncoder(cfrSig).MethodSignature(isInstanceMethod: true).Parameters(
            1,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> p.AddParameter().Type().String()
        )

        let _ = mb.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            mb.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        // Forged local System.Reflection.AssemblyMetadataAttribute (MethodDef #1)
        let forgedAsmMetaCtor = mb.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            mb.GetOrAddString(".ctor"),
            mb.GetOrAddBlob(asmMetaSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let _ = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Sealed,
            mb.GetOrAddString("System.Reflection"),
            mb.GetOrAddString("AssemblyMetadataAttribute"),
            cast[EntityHandle](attrRef),
            MetadataTokens.FieldDefinitionHandle(1),
            forgedAsmMetaCtor
        )
        // Forged local System.Runtime.CompilerServices.CompilerFeatureRequiredAttribute (MethodDef #2)
        let forgedCfrCtor = mb.AddMethodDefinition(
            MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            mb.GetOrAddString(".ctor"),
            mb.GetOrAddBlob(cfrSig),
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let _ = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Sealed,
            mb.GetOrAddString("System.Runtime.CompilerServices"),
            mb.GetOrAddString("CompilerFeatureRequiredAttribute"),
            cast[EntityHandle](attrRef),
            MetadataTokens.FieldDefinitionHandle(1),
            forgedCfrCtor
        )
        let _ = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
            mb.GetOrAddString("ForgedProto5144"),
            mb.GetOrAddString("IForgedManifestProto"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(3)
        )
        let forgedFeatureDef = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
            mb.GetOrAddString("ForgedProto5144"),
            mb.GetOrAddString("IForgedFeatureProto"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(3)
        )

        let BuildPairAttr = func (k string, v string) BlobHandle {
            let b = BlobBuilder()
            b.WriteUInt16(1)
            b.WriteSerializedString(k)
            b.WriteSerializedString(v)
            b.WriteUInt16(0)
            return mb.GetOrAddBlob(b)
        }
        let BuildSingleAttr = func (v string) BlobHandle {
            let b = BlobBuilder()
            b.WriteUInt16(1)
            b.WriteSerializedString(v)
            b.WriteUInt16(0)
            return mb.GetOrAddBlob(b)
        }
        let _ = mb.AddCustomAttribute(
            EntityHandle.AssemblyDefinition,
            cast[EntityHandle](forgedAsmMetaCtor),
            BuildPairAttr(NativeProtocolMetadata.FeatureKey, NativeProtocolMetadata.Schema)
        )
        let _ = mb.AddCustomAttribute(
            EntityHandle.AssemblyDefinition,
            cast[EntityHandle](forgedAsmMetaCtor),
            BuildPairAttr(
                NativeProtocolMetadata.Key,
                "{\"schema\":\"6b105e95-6860-496a-9acb-d81bc250a275/1\",\"declarations\":[{\"type\":\"ForgedProto5144.IForgedManifestProto\",\"slots\":[]}],\"entries\":[]}"
            )
        )
        let _ = mb.AddCustomAttribute(
            cast[EntityHandle](forgedFeatureDef),
            cast[EntityHandle](forgedCfrCtor),
            BuildSingleAttr(NativeProtocolMetadata.FeatureName)
        )

        let peBuilder = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(mb), BlobBuilder())
        let peBlob = BlobBuilder()
        let _ = peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
    }

    private func EmitAbsentMvidFixedArraySpoofAssembly(outputPath string) {
        let mb = MetadataBuilder()
        // Intentionally pass default(GuidHandle) so MVID is absent (Guid.Empty)!
        let _ = mb.AddModule(
            0,
            mb.GetOrAddString("Gsharp.Runtime.Values.dll"),
            default(GuidHandle),
            default(GuidHandle),
            default(GuidHandle)
        )
        let _ = mb.AddAssembly(
            mb.GetOrAddString(NativeSliceTypes.AssemblyName),
            FixedArrayAbi.ExpectedOwnerVersion,
            default(StringHandle),
            default(BlobHandle),
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let coreRef = mb.AddAssemblyReference(
            mb.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            mb.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let valueTypeRef = mb.AddTypeReference(
            cast[EntityHandle](coreRef),
            mb.GetOrAddString("System"),
            mb.GetOrAddString("ValueType")
        )
        let _ = mb.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            mb.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let leafDef = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
            mb.GetOrAddString("Gsharp.Values.FixedArrays.V1"),
            mb.GetOrAddString("Leaf`1"),
            cast[EntityHandle](valueTypeRef),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let _ = mb.AddGenericParameter(
            cast[EntityHandle](leafDef),
            GenericParameterAttributes.None,
            mb.GetOrAddString("T"),
            0
        )
        let peBuilder = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(mb), BlobBuilder())
        let peBlob = BlobBuilder()
        let _ = peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
    }

    private func EmitFeatureAndProtocolAssembly(outputPath string, assemblyName string) {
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
            default(AssemblyFlags),
            AssemblyHashAlgorithm.Sha1
        )
        let coreRef = mb.AddAssemblyReference(
            mb.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            mb.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let objectRef = mb.AddTypeReference(
            cast[EntityHandle](coreRef),
            mb.GetOrAddString("System"),
            mb.GetOrAddString("Object")
        )
        let cfrRef = mb.AddTypeReference(
            cast[EntityHandle](coreRef),
            mb.GetOrAddString("System.Runtime.CompilerServices"),
            mb.GetOrAddString("CompilerFeatureRequiredAttribute")
        )
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            1,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> p.AddParameter().Type().String()
        )
        let cfrCtor = mb.AddMemberReference(
            cast[EntityHandle](cfrRef),
            mb.GetOrAddString(".ctor"),
            mb.GetOrAddBlob(ctorSig)
        )

        let _ = mb.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            mb.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let futureDef = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.BeforeFieldInit,
            mb.GetOrAddString(assemblyName),
            mb.GetOrAddString("FutureFeatureType"),
            cast[EntityHandle](objectRef),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let protoDef = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
            mb.GetOrAddString(assemblyName),
            mb.GetOrAddString("INativeProto"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )

        let BuildStringAttr = func (value string) BlobHandle {
            let b = BlobBuilder()
            b.WriteUInt16(1)
            b.WriteSerializedString(value)
            b.WriteUInt16(0)
            return mb.GetOrAddBlob(b)
        }
        let _ = mb.AddCustomAttribute(
            cast[EntityHandle](futureDef),
            cast[EntityHandle](cfrCtor),
            BuildStringAttr("UnsupportedFutureFeature5144")
        )
        let _ = mb.AddCustomAttribute(
            cast[EntityHandle](protoDef),
            cast[EntityHandle](cfrCtor),
            BuildStringAttr("GSharp.NativeProtocols.v1")
        )

        let peBuilder = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(mb), BlobBuilder())
        let peBlob = BlobBuilder()
        let _ = peBuilder.Serialize(peBlob)
        using let stream = File.Create(outputPath)
        peBlob.WriteContentTo(stream)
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
        let key = set.WellKnown.TryGet(fullName) ?? set.TryResolveName(fullName)
        Assert.NotNull(key)
        let sym = set.GetTypeSymbol(key!!)
        Assert.NotNull(sym)
        return sym!!
    }

    private func RequireCoreLibType(set ReferenceImageSet, fullName string) MetadataTypeSymbol {
        for mod_ in set.Modules {
            if mod_.IsCoreLibrary {
                for handle in mod_.Reader.TypeDefinitions {
                    if string.Equals(mod_.GetFullName(handle), fullName, StringComparison.Ordinal) {
                        return mod_.GetTypeSymbol(handle)
                    }
                }
            }
        }
        throw InvalidOperationException("Core library type '$fullName' not found in ReferenceImageSet.")
    }

    private func ScanFileForClrType(filePath string, offenders List[string]) {
        let lines = File.ReadAllLines(filePath)
        let relative = Path.GetRelativePath(TestSource.Root, filePath)
        let rx = Regex("(\\.ClrType\\b|\\bClrType\\s*:)")
        for var i = 0; i < lines.Length; i++ {
            let stripped = StripLineCommentAndStrings(lines[i])
            if rx.IsMatch(stripped) {
                offenders.Add("$relative:${i + 1}: ${lines[i].Trim()}")
            }
        }
    }

    private func ScanFileForBareClrType(filePath string, offenders List[string]) {
        let lines = File.ReadAllLines(filePath)
        let relative = Path.GetRelativePath(TestSource.Root, filePath)
        let rx = Regex("\\bClrType\\b")
        for var i = 0; i < lines.Length; i++ {
            let stripped = StripLineCommentAndStrings(lines[i])
            if rx.IsMatch(stripped) {
                offenders.Add("$relative:${i + 1}: ${lines[i].Trim()}")
            }
        }
    }

    private func StripLineCommentAndStrings(line string) string {
        let sb = StringBuilder(line.Length)
        var inString = false
        var escaped = false
        for var i = 0; i < line.Length; i++ {
            let ch = line[i]
            if inString {
                if escaped {
                    escaped = false
                } else if ch == '\\' {
                    escaped = true
                } else if ch == '"' {
                    inString = false
                }
                continue
            }
            if ch == '/' && i + 1 < line.Length && line[i + 1] == '/' {
                break
            }
            if ch == '"' {
                inString = true
                continue
            }
            sb.Append(ch)
        }
        return sb.ToString()
    }
}
