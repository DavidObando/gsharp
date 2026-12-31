// <copyright file="Issue5144MemberLookupHandleBackedTests.gs" company="GSharp">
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
import GSharpBinder = GSharp.Core.CodeAnalysis.Binding.Binder
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Linq.Expressions
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Security.Cryptography
import System.Text
import System.Text.RegularExpressions
import System.Threading
import Xunit

/// ADR-0209 PR 6e-iv (#5144): source-level `.ClrType` regression guard and handle-backed (`ClrType == nil`)
/// behavioral tests for `MemberLookup`, `ExpressionBinder.Access.*`, `ExpressionBinder.ImportedExtensionMembers`,
/// `Binder*`, and `MemberLookupHandleQueries`.
open class Issue5144MemberLookupHandleBackedTests {
    // -------------------------------------------------------------------------
    // 1. Source-level regression guard: 0 `.ClrType` / `ClrType:` code reads
    //    across all 9 migrated files and `MemberLookupHandleQueries.gs`
    // -------------------------------------------------------------------------

    @Fact
    func No_ClrType_References_In_Migrated_6eiv_Binding_Files() {
        let offenders = List[string]()
        let targets = []string{
            "src/Core/CodeAnalysis/Binding/ExpressionBinder.Access.MemberLookup",
            "src/Core/CodeAnalysis/Binding/Binder",
            "src/Core/CodeAnalysis/Binding/MemberLookup",
            "src/Core/CodeAnalysis/Binding/ExpressionBinder.ImportedExtensionMembers",
            "src/Core/CodeAnalysis/Binding/ExpressionBinder.Access.Accessor",
            "src/Core/CodeAnalysis/Binding/Binder.NativeProtocols",
            "src/Core/CodeAnalysis/Binding/BinderContext",
            "src/Core/CodeAnalysis/Binding/Binder.FixedArrayImports",
            "src/Core/CodeAnalysis/Binding/Binder.NativeProtocolImport",
            "src/Core/CodeAnalysis/Binding/MemberLookupHandleQueries"
        }
        Assert.Equal(10, targets.Length)
        for rel in targets {
            let fullPath = TestSource.SourcePath(rel)
            Assert.True(File.Exists(fullPath), "Expected source file not found: $fullPath")
            ScanFileForClrType(fullPath, offenders)
        }
        if offenders.Count > 0 {
            let sb = StringBuilder()
            sb.AppendLine(
                "ADR-0209 PR 6e-iv regression: found ${offenders.Count} `ClrType` code reference(s) in migrated binding files:"
            )
            for offender in offenders {
                sb.AppendLine("  $offender")
            }
            Assert.Fail(sb.ToString())
        }
    }

    // -------------------------------------------------------------------------
    // 2. Receiver-aware nullability over handle-backed symbols (`ClrType == nil`):
    //    List[string?], Dictionary[string, int32?], oblivious T!, [Nullable(2)] open T,
    //    and multi-instantiation interface declaring context
    // -------------------------------------------------------------------------

    @Fact
    func MemberLookup_HandleBacked_ReceiverNullability_And_OpenSlotRules() {
        using let annotatedFixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace NullBox5144 {\n" +
                "    public interface IBox<T> {\n" +
                "        T Value { get; }\n" +
                "    }\n" +
                "    public class Box<T> : IBox<T> {\n" +
                "        public T Value => default!;\n" +
                "        public T? MaybeValue => default;\n" +
                "        public T? MaybeField;\n" +
                "        public event EventHandler<T>? Changed;\n" +
                "        public T? Echo(T? input) => input;\n" +
                "        public T this[int index] => default!;\n" +
                "    }\n" +
                "    public class MultiBox : IBox<int>, IBox<string> {\n" +
                "        int IBox<int>.Value => 7;\n" +
                "        string IBox<string>.Value => \"hi\";\n" +
                "    }\n" +
                "}\n",
            assemblyName: "NullBox5144Lib"
        )
        using let obliviousFixture = CSharpFixture(
            "#nullable disable\n" +
                "namespace Oblivious5144 {\n" +
                "    public class LegacyHolder {\n" +
                "        public string Name { get; set; }\n" +
                "        public string RawField;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "Oblivious5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences(
            []string{annotatedFixture.AssemblyPath, obliviousFixture.AssemblyPath}
        )
        let set = resolver.ImageSet!!
        let boxMod = set.FindModule("NullBox5144Lib")!!
        let oblMod = set.FindModule("Oblivious5144Lib")!!
        let boxDef = RequireType(boxMod, "NullBox5144.Box`1")
        let multiBoxDef = RequireType(boxMod, "NullBox5144.MultiBox")
        let legacyHolderDef = RequireType(oblMod, "Oblivious5144.LegacyHolder")
        let listDef = RequireWellKnown(set, "System.Collections.Generic.List`1")
        let dictDef = RequireWellKnown(set, "System.Collections.Generic.Dictionary`2")

        Assert.Null(boxDef.ClrType)
        Assert.Null(multiBoxDef.ClrType)
        Assert.Null(legacyHolderDef.ClrType)
        Assert.Null(listDef.ClrType)

        // 2a. Handle-backed List[string?] preserves string? on indexer/property/method return
        let nullableString = NullableTypeSymbol.Get(TypeSymbol.String)
        let listNullableString = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](nullableString))
        Assert.Null(listNullableString.ClrType)
        let listRefl = ResolveRefl(resolver, "System.Collections.Generic.List`1").MakeGenericType(
            ResolveRefl(resolver, "System.String")
        )
        let listIndexer = listRefl.GetProperty("Item")!!
        let listItemType = MemberLookup.GetClrPropertyTypeSymbol(listNullableString, listIndexer)
        Assert.True(listItemType.IsStatedNullable)
        let hasListUnderlying = listItemType.TryGetReferenceNullableUnderlying(out var listElemUnderlying)
        Assert.True(hasListUnderlying)
        Assert.Equal(TypeSymbol.String, listElemUnderlying)

        // 2b. Handle-backed Dictionary[string, int32?] preserves int32? on indexer
        let nullableInt32 = NullableTypeSymbol.Get(TypeSymbol.Int32)
        let dictSym = set.GetConstructed(dictDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String, nullableInt32))
        Assert.Null(dictSym.ClrType)
        let dictRefl = ResolveRefl(resolver, "System.Collections.Generic.Dictionary`2").MakeGenericType(
            ResolveRefl(resolver, "System.String"),
            ResolveRefl(resolver, "System.Nullable`1").MakeGenericType(ResolveRefl(resolver, "System.Int32"))
        )
        let dictIndexer = dictRefl.GetProperty("Item")!!
        let dictValType = MemberLookup.GetClrPropertyTypeSymbol(dictSym, dictIndexer)
        Assert.True(dictValType.IsValueTypeNullable)
        let hasDictUnderlying = dictValType.TryGetValueNullableUnderlying(out var dictIntUnderlying)
        Assert.True(hasDictUnderlying)
        Assert.Equal(TypeSymbol.Int32, dictIntUnderlying)

        // 2c. [Nullable(2)] on open T: ref -> T?, value -> unchanged, unconstrained in-scope U -> U! (#4385)
        let importCtx = CompilationImportContext(set)
        let boxString = importCtx.GetConstructed(boxDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let boxInt = importCtx.GetConstructed(boxDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let unconstrainedU = TypeParameterSymbol("U", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let boxU = importCtx.GetConstructed(boxDef, ImmutableArray.Create[TypeSymbol](unconstrainedU))
        let boxOpenRefl = ResolveRefl(resolver, "NullBox5144.Box`1")
        let reflString = ResolveRefl(resolver, "System.String")
        let reflInt = ResolveRefl(resolver, "System.Int32")
        let reflObj = ResolveRefl(resolver, "System.Object")

        let maybePropStr = boxOpenRefl.MakeGenericType(reflString).GetProperty("MaybeValue")!!
        let maybePropInt = boxOpenRefl.MakeGenericType(reflInt).GetProperty("MaybeValue")!!
        let maybePropObj = boxOpenRefl.MakeGenericType(reflObj).GetProperty("MaybeValue")!!
        let maybeFieldStr = boxOpenRefl.MakeGenericType(reflString).GetField("MaybeField")!!
        let echoMethodStr = boxOpenRefl.MakeGenericType(reflString).GetMethod("Echo")!!
        let changedEventStr = boxOpenRefl.MakeGenericType(reflString).GetEvent("Changed")!!

        let resolvedStrMaybe = MemberLookup.GetClrPropertyTypeSymbol(boxString, maybePropStr)
        Assert.True(resolvedStrMaybe.IsStatedNullable)
        let hasMaybeStrInner = resolvedStrMaybe.TryGetReferenceNullableUnderlying(out var maybeStrInner)
        Assert.True(hasMaybeStrInner)
        Assert.Equal(TypeSymbol.String, maybeStrInner)

        let resolvedIntMaybe = MemberLookup.GetClrPropertyTypeSymbol(boxInt, maybePropInt)
        Assert.False(resolvedIntMaybe.IsStatedNullable)
        Assert.Equal(TypeSymbol.Int32, resolvedIntMaybe)

        let resolvedUMaybe = MemberLookup.GetClrPropertyTypeSymbol(boxU, maybePropObj)
        Assert.False(resolvedUMaybe.IsStatedNullable)
        Assert.Equal(ReferenceNullabilityKind.Platform, resolvedUMaybe.ReferenceNullability)
        Assert.Equal(PlatformTypeSymbol.Get(unconstrainedU), resolvedUMaybe)

        let resolvedFieldStr = MemberLookup.GetClrFieldTypeSymbol(boxString, maybeFieldStr)
        Assert.True(resolvedFieldStr.IsStatedNullable)

        let resolvedEchoRet = MemberLookup.GetClrMethodReturnTypeSymbol(boxString, echoMethodStr)
        let resolvedEchoParam = MemberLookup.GetClrMethodParameterTypeSymbol(boxString, echoMethodStr, 0)
        Assert.True(resolvedEchoRet.IsStatedNullable)
        Assert.True(resolvedEchoParam.IsStatedNullable)

        let resolvedEventHandler = MemberLookup.GetClrEventHandlerTypeSymbol(boxString, changedEventStr)
        Assert.False(resolvedEventHandler.IsStatedNullable)
        Assert.True(MetadataTypeSymbolQueries.HasFullName(resolvedEventHandler, "System.EventHandler`1"))

        // 2d. Oblivious unannotated assembly produces PlatformTypeSymbol (T!), distinct from NullableTypeSymbol (T?)
        let legacyRefl = ResolveRefl(resolver, "Oblivious5144.LegacyHolder")
        let legacyNameProp = legacyRefl.GetProperty("Name")!!
        let legacyField = legacyRefl.GetField("RawField")!!
        let legacyNameType = MemberLookup.GetClrPropertyTypeSymbol(legacyHolderDef, legacyNameProp)
        let legacyFieldType = MemberLookup.GetClrFieldTypeSymbol(legacyHolderDef, legacyField)
        Assert.Equal(ReferenceNullabilityKind.Platform, legacyNameType.ReferenceNullability)
        Assert.False(legacyNameType.IsStatedNullable)
        Assert.Equal(ReferenceNullabilityKind.Platform, legacyFieldType.ReferenceNullability)
        Assert.False(legacyFieldType.IsStatedNullable)

        // 2e. Multi-instantiation interface declaring context distinguishes IBox<int> vs IBox<string>
        let iBoxOpenRefl = ResolveRefl(resolver, "NullBox5144.IBox`1")
        let iBoxIntProp = iBoxOpenRefl.MakeGenericType(reflInt).GetProperty("Value")!!
        let iBoxStrProp = iBoxOpenRefl.MakeGenericType(reflString).GetProperty("Value")!!
        Assert.Equal(TypeSymbol.Int32, MemberLookup.GetClrPropertyTypeSymbol(multiBoxDef, iBoxIntProp))
        Assert.Equal(TypeSymbol.String, MemberLookup.GetClrPropertyTypeSymbol(multiBoxDef, iBoxStrProp))

        // 2f. Handle-backed relationships & hierarchy argument enumeration
        let relationships = MemberLookup.GetClrRelationshipTypeSymbols(boxString)
        Assert.NotEmpty(relationships)
        Assert.Contains(relationships, (r TypeSymbol) -> MetadataTypeSymbolQueries.HasFullName(r, "NullBox5144.IBox`1"))
        let enumArgs = MemberLookup
            .EnumerateConstructedTypeArgumentsThroughHierarchy(multiBoxDef, iBoxOpenRefl)
            .ToArray()
        Assert.Equal(2, enumArgs.Length)
    }

    // -------------------------------------------------------------------------
    // 3. Binder constraints, return-shape queries, substitution, narrowing,
    //    and static member discovery on handle-backed (`ClrType == nil`) symbols
    // -------------------------------------------------------------------------

    @Fact
    func Binder_HandleBacked_Constraints_ReturnShapes_Substitution_And_StaticMembers() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace Constraints5144 {\n" +
                "    public interface ITagged {}\n" +
                "    public class BaseEntity : ITagged {\n" +
                "        public static int SharedValue => 42;\n" +
                "        public BaseEntity() {}\n" +
                "    }\n" +
                "    public sealed class DerivedEntity : BaseEntity {\n" +
                "        public DerivedEntity(int id) {}\n" +
                "    }\n" +
                "    public struct ValuePayload : ITagged {\n" +
                "        public int X;\n" +
                "    }\n" +
                "    public static class StaticHolder {\n" +
                "        public static string Ping() => \"ok\";\n" +
                "    }\n" +
                "}\n",
            assemblyName: "Constraints5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod_ = set.FindModule("Constraints5144Lib")!!

        let iTagged = RequireType(mod_, "Constraints5144.ITagged")
        let baseEntity = RequireType(mod_, "Constraints5144.BaseEntity")
        let derivedEntity = RequireType(mod_, "Constraints5144.DerivedEntity")
        let valuePayload = RequireType(mod_, "Constraints5144.ValuePayload")
        let staticHolder = RequireType(mod_, "Constraints5144.StaticHolder")

        Assert.Null(iTagged.ClrType)
        Assert.Null(baseEntity.ClrType)
        Assert.Null(derivedEntity.ClrType)
        Assert.Null(valuePayload.ClrType)
        Assert.Null(staticHolder.ClrType)

        // Constraint predicates over handle-backed symbols
        Assert.True(GSharpBinder.IsReferenceTypeForConstraint(baseEntity))
        Assert.False(GSharpBinder.IsReferenceTypeForConstraint(valuePayload))
        Assert.True(GSharpBinder.IsNonNullableValueTypeForConstraint(valuePayload))
        Assert.False(GSharpBinder.IsNonNullableValueTypeForConstraint(baseEntity))
        Assert.True(GSharpBinder.HasDefaultConstructorForConstraint(baseEntity))
        Assert.False(GSharpBinder.HasDefaultConstructorForConstraint(derivedEntity))
        Assert.True(GSharpBinder.HasDefaultConstructorForConstraint(valuePayload))
        Assert.True(GSharpBinder.SatisfiesClassConstraint(derivedEntity, baseEntity))
        Assert.False(GSharpBinder.SatisfiesClassConstraint(valuePayload, baseEntity))
        Assert.True(GSharpBinder.SatisfiesClrInterfaceConstraint(derivedEntity, iTagged, tp: nil))
        Assert.True(GSharpBinder.SatisfiesClrInterfaceConstraint(valuePayload, iTagged, tp: nil))
        Assert.False(GSharpBinder.SatisfiesClrInterfaceConstraint(staticHolder, iTagged, tp: nil))
        Assert.True(GSharpBinder.SatisfiesDependentBound(derivedEntity, baseEntity, tp: nil))
        Assert.True(GSharpBinder.SatisfiesDependentBound(valuePayload, iTagged, tp: nil))
        Assert.True(GSharpBinder.SameConstraintType(baseEntity, baseEntity))
        Assert.False(GSharpBinder.SameConstraintType(baseEntity, derivedEntity))

        // Static member discovery, static-class check, and narrowing runtime-type identity
        Assert.True(MemberLookupHandleQueries.IsImportedStaticClass(staticHolder))
        Assert.False(MemberLookupHandleQueries.IsImportedStaticClass(baseEntity))
        Assert.True(MemberLookupHandleQueries.ImportedTypeExposesStaticMember(baseEntity, "SharedValue"))
        Assert.True(MemberLookupHandleQueries.ImportedTypeExposesStaticMember(derivedEntity, "SharedValue"))
        Assert.False(MemberLookupHandleQueries.ImportedTypeExposesStaticMember(derivedEntity, "DoesNotExist"))
        Assert.False(BinderContext.NarrowedReadChangesRuntimeType(baseEntity, baseEntity))
        Assert.True(BinderContext.NarrowedReadChangesRuntimeType(baseEntity, derivedEntity))

        // Native protocol payload eligibility & deterministic assembly sorting key
        Assert.True(MemberLookupHandleQueries.IsSupportedNativeProtocolImportedPayload(derivedEntity))
        Assert.True(MemberLookupHandleQueries.IsSupportedNativeProtocolImportedPayload(valuePayload))
        Assert.False(MemberLookupHandleQueries.IsSupportedNativeProtocolImportedPayload(baseEntity))
        Assert.False(MemberLookupHandleQueries.IsSupportedNativeProtocolImportedPayload(iTagged))
        Assert.Contains("Constraints5144Lib", MemberLookupHandleQueries.GetAssemblyFullNameOrEmpty(derivedEntity))

        // Iterator / AsyncIterator / AsyncSequence / Task return-shape predicates & SubstituteType
        let iEnumDef = RequireWellKnown(set, "System.Collections.Generic.IEnumerable`1")
        let iAsyncEnumDef = RequireWellKnown(set, "System.Collections.Generic.IAsyncEnumerable`1")
        let taskDef = RequireWellKnown(set, "System.Threading.Tasks.Task")
        let taskOfTDef = RequireWellKnown(set, "System.Threading.Tasks.Task`1")
        let indexDef = RequireWellKnown(set, "System.Index")
        let rangeDef = RequireWellKnown(set, "System.Range")
        let tpT = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let importCtx = CompilationImportContext(set)
        let iEnumT = importCtx.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](tpT))
        let iAsyncEnumInt = set.GetConstructed(iAsyncEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let taskOfInt = set.GetConstructed(taskOfTDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))

        Assert.True(GSharpBinder.IsIteratorReturnType(iEnumT))
        Assert.True(GSharpBinder.IsIteratorReturnType(iAsyncEnumInt))
        Assert.True(MemberLookupHandleQueries.IsAsyncIteratorReturnTypeImported(iAsyncEnumInt))
        Assert.True(MemberLookupHandleQueries.IsAsyncSequenceReturnTypeImported(iAsyncEnumInt))
        Assert.True(MemberLookupHandleQueries.IsTaskShapedReturnImported(taskDef))
        Assert.True(MemberLookupHandleQueries.IsTaskShapedReturnImported(taskOfInt))
        Assert.True(MemberLookupHandleQueries.IsWellKnownSystemIndex(indexDef))
        Assert.True(MemberLookupHandleQueries.IsWellKnownSystemRange(rangeDef))

        let substituted = GSharpBinder.SubstituteType(
            iEnumT,
            Dictionary[TypeParameterSymbol, TypeSymbol]{[tpT] = TypeSymbol.String}
        )
        Assert.IsType[ConstructedMetadataTypeSymbol](substituted)
        let subArgs = GSharpBinder.GetClrGenericArguments(substituted)
        Assert.Single(subArgs)
        Assert.Equal(TypeSymbol.String, subArgs[0])

        // MetadataArrayTypeSymbol slice/index element extraction & AsyncEnumerable element type
        let metaSzArray = set.GetArray(baseEntity)
        let metaNonSzArray = set.GetNonVectorArray(baseEntity)
        Assert.Equal(baseEntity, ExpressionBinder.GetArraySliceElementType(metaSzArray))
        Assert.Null(ExpressionBinder.GetArraySliceElementType(metaNonSzArray))
        Assert.Equal(baseEntity, ExpressionBinder.GetIndexElementType(metaSzArray))
        Assert.Equal(baseEntity, ExpressionBinder.GetIndexElementType(metaNonSzArray))
        let hasAsyncElem = MemberLookup.TryGetAsyncEnumerableElementType(iAsyncEnumInt, out var asyncElem)
        Assert.True(hasAsyncElem)
        Assert.Equal(TypeSymbol.Int32, asyncElem)
    }

    // -------------------------------------------------------------------------
    // 4. Cross-assembly MVID isolation / framework spoof rejection:
    //    third-party DLL declaring fake `System.*` types must NEVER match
    // -------------------------------------------------------------------------

    @Fact
    func MemberLookupHandleQueries_Rejects_Spoofed_Framework_Types_From_ThirdParty_Assembly() {
        using let spoofFixture = CSharpFixture(
            "namespace System {\n" +
                "    public struct Index {}\n" +
                "    public struct Range {}\n" +
                "    public class MulticastDelegate {}\n" +
                "    public sealed class Action : MulticastDelegate {}\n" +
                "}\n" +
                "namespace System.Threading.Tasks {\n" +
                "    public class Task {}\n" +
                "    public class Task<T> {}\n" +
                "}\n" +
                "namespace System.Collections.Generic {\n" +
                "    public interface IAsyncEnumerable<T> {}\n" +
                "}\n" +
                "namespace System.Linq.Expressions {\n" +
                "    public class Expression<TDelegate> {}\n" +
                "}\n",
            assemblyName: "SpoofedFramework5144"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{spoofFixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let spoofMod = set.FindModule("SpoofedFramework5144")!!

        let fakeIndex = RequireType(spoofMod, "System.Index")
        let fakeRange = RequireType(spoofMod, "System.Range")
        let fakeAction = RequireType(spoofMod, "System.Action")
        let fakeTask = RequireType(spoofMod, "System.Threading.Tasks.Task")
        let fakeTaskOfT = set.GetConstructed(
            RequireType(spoofMod, "System.Threading.Tasks.Task`1"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        let fakeAsyncEnum = set.GetConstructed(
            RequireType(spoofMod, "System.Collections.Generic.IAsyncEnumerable`1"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        let fakeExpr = set.GetConstructed(
            RequireType(spoofMod, "System.Linq.Expressions.Expression`1"),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )

        Assert.False(MemberLookupHandleQueries.IsWellKnownSystemIndex(fakeIndex))
        Assert.False(MemberLookupHandleQueries.IsWellKnownSystemRange(fakeRange))
        Assert.False(MemberLookupHandleQueries.IsTaskShapedReturnImported(fakeTask))
        Assert.False(MemberLookupHandleQueries.IsTaskShapedReturnImported(fakeTaskOfT))
        Assert.False(MemberLookupHandleQueries.IsIteratorReturnTypeImported(fakeAsyncEnum))
        Assert.False(MemberLookupHandleQueries.IsAsyncIteratorReturnTypeImported(fakeAsyncEnum))
        Assert.False(MemberLookupHandleQueries.IsAsyncSequenceReturnTypeImported(fakeAsyncEnum))
        Assert.False(MemberLookupHandleQueries.TryGetMetadataExpressionTreeDelegateType(fakeExpr, out _))
        Assert.False(
            MemberLookupHandleQueries.IsNaturalStructuralDelegateTarget(
                FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, TypeSymbol.Void),
                fakeAction
            )
        )
    }

    // -------------------------------------------------------------------------
    // 5. End-to-end `handles` vs `mlc` compilation parity across member lookup,
    //    accessibility (`InternalsVisibleTo` / `protected`), static abstract
    //    interface members, imported extension methods & C# 14 extension blocks,
    //    and accessors
    // -------------------------------------------------------------------------

    @Fact
    func EndToEnd_Handles_And_Mlc_Parity_For_MemberLookup_Extensions_Accessors_And_Accessibility() {
        using let libFixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "using System.Runtime.CompilerServices;\n" +
                "[assembly: InternalsVisibleTo(\"ParityConsumer5144\")]\n" +
                "namespace ParityLib5144 {\n" +
                "    public interface IFactory<TSelf> where TSelf : IFactory<TSelf> {\n" +
                "        static abstract TSelf Create(int value);\n" +
                "    }\n" +
                "    public struct Counter : IFactory<Counter> {\n" +
                "        public int Value;\n" +
                "        public Counter(int value) { Value = value; }\n" +
                "        public static Counter Create(int value) => new Counter(value);\n" +
                "    }\n" +
                "    public class WidgetBase<T> {\n" +
                "        public class NestedTag {\n" +
                "            public static int Code => 99;\n" +
                "        }\n" +
                "        public T? Label { get; set; }\n" +
                "        protected int ProtectedSeed => 5;\n" +
                "        internal int FriendBonus => 3;\n" +
                "        public event EventHandler? Updated;\n" +
                "        public int this[int i] => i + 1;\n" +
                "        protected void RaiseUpdated() => Updated?.Invoke(this, EventArgs.Empty);\n" +
                "    }\n" +
                "    public static class WidgetExtensions {\n" +
                "        public static int DoubleSeed<T>(this WidgetBase<T> w, int x) => x * 2;\n" +
                "        public static int SafeBonus<T>(this WidgetBase<T>? w) => w == null ? 0 : 11;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "ParityLib5144"
        )

        let source = "package ParityConsumer5144\n" +
            "import System\n" +
            "import System.Collections.Generic\n" +
            "import ParityLib5144\n" +
            "public class LocalItem {\n" +
            "    public var Id int32\n" +
            "    public init(id int32) { Id = id }\n" +
            "}\n" +
            "public class DerivedWidget : WidgetBase[LocalItem] {\n" +
            "    public func Compute() int32 {\n" +
            "        let code = DerivedWidget.NestedTag.Code\n" +
            "        let idxVal = this[4]\n" +
            "        let extVal = this.DoubleSeed(6)\n" +
            "        let safeVal = this.SafeBonus()\n" +
            "        return this.ProtectedSeed + this.FriendBonus + code + idxVal + extVal + safeVal\n" +
            "    }\n" +
            "}\n" +
            "public func MakeWithStaticAbstract[T IFactory[T]](v int32) T -> T.Create(v)\n" +
            "public func RunAll() int32 {\n" +
            "    let w = DerivedWidget()\n" +
            "    let items = List[LocalItem]()\n" +
            "    items.Add(LocalItem(7))\n" +
            "    let c = MakeWithStaticAbstract[Counter](3)\n" +
            "    return w.Compute() + items[0].Id + c.Value\n" +
            "}\n"

        var mlcBytes = Array.Empty[uint8]()
        var handlesBytes = Array.Empty[uint8]()
        var compareBytes = Array.Empty[uint8]()

        {
            using let mlcMode = MetadataModel.Override(MetadataModelMode.Mlc)
            using let mlcResolver = ReferenceResolver.WithReferences([]string{libFixture.AssemblyPath})
            mlcBytes = EmitDeterministicBytes(source, mlcResolver, assemblyName: "ParityConsumer5144")
        }
        {
            using let handlesMode = MetadataModel.Override(MetadataModelMode.Handles)
            using let handlesResolver = ReferenceResolver.WithReferences([]string{libFixture.AssemblyPath})
            Assert.NotNull(handlesResolver.ImageSet)
            handlesBytes = EmitDeterministicBytes(source, handlesResolver, assemblyName: "ParityConsumer5144")
        }
        {
            using let compareMode = MetadataModel.Override(MetadataModelMode.Compare)
            using let measurements = CompilationMeasurements.Start("parity-6eiv")
            using let compareResolver = ReferenceResolver.WithReferences([]string{libFixture.AssemblyPath})
            Assert.NotNull(compareResolver.ImageSet)
            compareBytes = EmitDeterministicBytes(source, compareResolver, assemblyName: "ParityConsumer5144")
            Assert.Equal(0, measurements.GetCounter(MetadataModelComparison.CounterName))
        }

        Assert.NotEmpty(mlcBytes)
        Assert.Equal(mlcBytes, handlesBytes)
        Assert.Equal(SHA256.HashData(mlcBytes), SHA256.HashData(handlesBytes))
        Assert.Equal(SHA256.HashData(mlcBytes), SHA256.HashData(compareBytes))
    }

    // -------------------------------------------------------------------------
    // 6. Round-1 Copilot review & fixpoint regression tests
    // -------------------------------------------------------------------------

    @Fact
    func FixpointRegression_SliceOfNamedTuplesWithSourceTypes_BindsLinqWhereAndAll() {
        let source = "package FixpointLinq5144\n" +
            "import System\n" +
            "import System.Collections.Generic\n" +
            "import System.Linq\n" +
            "public interface IOwner {\n" +
            "    func Id() int32;\n" +
            "}\n" +
            "public class SlotInfo {\n" +
            "    public var Name string = \"\"\n" +
            "}\n" +
            "public func FilterSlots(items List[(Owner IOwner, Slot SlotInfo)]) int32 {\n" +
            "    let conflicts = items.Where((c (Owner IOwner, Slot SlotInfo)) -> c.Slot.Name == \"x\").ToArray()\n" +
            "    let best = conflicts.Where(\n" +
            "        (c (Owner IOwner, Slot SlotInfo)) -> conflicts.All(\n" +
            "            (o (Owner IOwner, Slot SlotInfo)) -> object.ReferenceEquals(c.Owner, o.Owner)\n" +
            "        )\n" +
            "    ).ToArray()\n" +
            "    return best.Length\n" +
            "}\n"

        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let modeOverride = MetadataModel.Override(mode)
            using let resolver = SampleReferences.CreateResolver()
            let program = BindProgram(source, resolver, assemblyName: "FixpointLinq5144")
            let errors = program.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error).ToArray()
            Assert.True(
                errors.Length == 0,
                "Mode $mode failed: ${string.Join("; ", errors.Select((d Diagnostic) -> d.ToString()))}"
            )

            // Verify MemberLookup.TryProjectErasedClrType preserves ValueTuple<object, object>[] (never object[]).
            let ownerIface = program.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IOwner")
            let slotClass = program.Structs.Single((s StructSymbol) -> s.Name == "SlotInfo")
            let tupleType = TupleTypeSymbol.Get(
                ImmutableArray.Create[TypeSymbol](ownerIface, slotClass),
                ImmutableArray.Create[string?]("Owner", "Slot")
            )
            let sliceOfTuple = SliceTypeSymbol.Get(tupleType)
            Assert.Null(
                MemberLookupHandleQueries.GetReflectionTypeOrNull(sliceOfTuple, resolver, allowSymbolicErasure: true)
            )
            let projectedOk = MemberLookup.TryProjectErasedClrType(sliceOfTuple, out var erased)
            Assert.True(projectedOk)
            Assert.NotNull(erased)
            Assert.True(erased.IsSZArray)
            Assert.Equal("System.ValueTuple`2", erased.GetElementType()!!.GetGenericTypeDefinition().FullName)
        }
    }

    @Fact
    func Round1_Finding1_HandleBackedStructWithUnsupportedCompilerFeatureCtor_RejectsNewConstraint() {
        let customBytes = BuildStructWithUnsupportedCtorFeatureImage("CtorFeat5144Lib")
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let hostResolver = SampleReferences.CreateResolver()
        let hostSet = hostResolver.ImageSet!!
        let images = ImmutableArray.CreateBuilder[ReferenceImage](hostSet.Modules.Length + 1)
        images.Add(ReferenceImage(customBytes, nil, true))
        for m in hostSet.Modules {
            images.Add(ReferenceImage(m.Image, m.Path, m.IsSearched))
        }
        let set = ReferenceImageSet(images.MoveToImmutable())
        let mod_ = set.FindModule("CtorFeat5144Lib")!!
        let unsupportedStruct = RequireType(mod_, "CtorFeat5144.UnsupportedCtorStruct")
        let plainStruct = RequireType(mod_, "CtorFeat5144.PlainStruct")
        Assert.Null(unsupportedStruct.ClrType)
        Assert.Null(plainStruct.ClrType)
        Assert.True(unsupportedStruct.Kinds.IsValueType)
        Assert.True(plainStruct.Kinds.IsValueType)

        Assert.False(GSharpBinder.HasDefaultConstructorForConstraint(unsupportedStruct))
        Assert.True(GSharpBinder.HasDefaultConstructorForConstraint(plainStruct))
    }

    @Fact
    func Issue6674_HandleBackedInheritedRequiredMembers_RejectNewConstraint() {
        using let fixture = CSharpFixture(
            "using System.Diagnostics.CodeAnalysis;\n" +
                "namespace Inherited6674 {\n" +
                "    public sealed class FeatureMarkerAttribute : System.Attribute {\n" +
                "        public FeatureMarkerAttribute(string name) { }\n" +
                "    }\n" +
                "    public class Base { public required int Value { get; init; } }\n" +
                "    public class Derived : Base { }\n" +
                "    public class Trusted : Base { [SetsRequiredMembers] public Trusted() { Value = 7; } }\n" +
                "}\n",
            assemblyName: "Inherited6674Lib"
        )
        DemoteCompilerFeatureRequiredConstructor(fixture.AssemblyPath, "FeatureMarkerAttribute")
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("Inherited6674Lib")!!
        let derived = RequireType(mod_, "Inherited6674.Derived")
        let trusted = RequireType(mod_, "Inherited6674.Trusted")
        Assert.Null(derived.ClrType)
        Assert.False(GSharpBinder.HasDefaultConstructorForConstraint(RequireType(mod_, "Inherited6674.Base")))
        Assert.False(GSharpBinder.HasDefaultConstructorForConstraint(derived))
        Assert.True(GSharpBinder.HasDefaultConstructorForConstraint(trusted))
    }

    /// Re-parents the `CompilerFeatureRequiredAttribute..ctor` MemberRef onto a same-module marker type, so that
    /// constructors keep no required-members marker (Roslyn always emits one).
    private func DemoteCompilerFeatureRequiredConstructor(path string, replacementName string) {
        let bytes = File.ReadAllBytes(path)
        using let stream = MemoryStream(bytes)
        using let pe = PEReader(stream)
        let reader = pe.GetMetadataReader()
        let replacement = reader.TypeDefinitions.Single(
            (handle TypeDefinitionHandle) -> reader.GetString(reader.GetTypeDefinition(handle).Name) == replacementName
        )
        let constructor = reader.MemberReferences.Single(
            (handle MemberReferenceHandle) -> {
                let member = reader.GetMemberReference(handle)
                return member.Parent.Kind == HandleKind.TypeReference &&
                    reader.GetString(reader.GetTypeReference(cast[TypeReferenceHandle](member.Parent)).Name) ==
                        "CompilerFeatureRequiredAttribute"
            }
        )
        let rva = pe.PEHeaders.CorHeader!!.MetadataDirectory.RelativeVirtualAddress
        let section = pe
            .PEHeaders
            .SectionHeaders
            .Single(
                (item SectionHeader) -> rva >= item.VirtualAddress && rva < item.VirtualAddress + item.SizeOfRawData
            )
        Assert.Equal(6, reader.GetTableRowSize(TableIndex.MemberRef))
        let offset = section.PointerToRawData +
            rva -
            section.VirtualAddress +
            reader.GetTableMetadataOffset(TableIndex.MemberRef) +
            (MetadataTokens.GetRowNumber(constructor) - 1) * 6
        // MemberRefParent coded index: tag 0 is TypeDef.
        let parent = MetadataTokens.GetRowNumber(replacement) << 3
        bytes[offset] = uint8(parent & 255)
        bytes[offset + 1] = uint8(parent >> 8)
        File.WriteAllBytes(path, bytes)
    }

    @Fact
    func Round1_Finding2_ClosedGenericMethod_OmittedSymbolicArgs_SubstitutesFromReflectedMethod() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace ClosedGenMethod5144 {\n" +
                "    public class Helper {\n" +
                "        public T Echo<T>(T value) => value;\n" +
                "        public T? EchoNullable<T>(T? value) => value;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "ClosedGenMethod5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod_ = set.FindModule("ClosedGenMethod5144Lib")!!
        let helperDef = RequireType(mod_, "ClosedGenMethod5144.Helper")
        Assert.Null(helperDef.ClrType)

        let helperRefl = ResolveRefl(resolver, "ClosedGenMethod5144.Helper")
        let reflString = ResolveRefl(resolver, "System.String")
        let openEcho = helperRefl.GetMethod("Echo")!!
        let closedEchoStr = openEcho.MakeGenericMethod(reflString)
        let closedEchoNullableStr = helperRefl.GetMethod("EchoNullable")!!.MakeGenericMethod(reflString)

        // Omitted symbolic args: must substitute T -> string from closedEchoStr (never leave open T).
        let retStr = MemberLookup.GetClrMethodReturnTypeSymbol(helperDef, closedEchoStr)
        let paramStr = MemberLookup.GetClrMethodParameterTypeSymbol(helperDef, closedEchoStr, 0)
        Assert.Equal(TypeSymbol.String, retStr)
        Assert.Equal(TypeSymbol.String, paramStr)

        let retNullableStr = MemberLookup.GetClrMethodReturnTypeSymbol(helperDef, closedEchoNullableStr)
        Assert.True(retNullableStr.IsStatedNullable)
        let hasInner = retNullableStr.TryGetReferenceNullableUnderlying(out var innerStr)
        Assert.True(hasInner)
        Assert.Equal(TypeSymbol.String, innerStr)

        // Explicitly supplied symbolic arg overrides reflected arg.
        let explicitNullableStr = NullableTypeSymbol.Get(TypeSymbol.String)
        let explicitRet = MemberLookup.GetClrMethodReturnTypeSymbol(
            helperDef,
            closedEchoStr,
            ImmutableArray.Create[TypeSymbol?](explicitNullableStr)
        )
        Assert.True(explicitRet.IsStatedNullable)

        // Genuinely open generic method keeps its open TypeParameterSymbol.
        let openRet = MemberLookup.GetClrMethodReturnTypeSymbol(helperDef, openEcho)
        Assert.IsType[TypeParameterSymbol](openRet)
    }

    @Fact
    func Round1_Finding3_DiamondHierarchy_DeduplicatesTraversalWide_WhileKeepingDistinctNullability() {
        let sb = StringBuilder()
        sb.AppendLine("#nullable enable")
        sb.AppendLine("namespace Diamond5144 {")
        sb.AppendLine("    public interface IRoot<T> {}")
        sb.AppendLine("    public interface IL0<T> : IRoot<T> {}")
        sb.AppendLine("    public interface IR0<T> : IRoot<T> {}")
        for var i = 1; i <= 18; i++ {
            sb.AppendLine("    public interface IL$i<T> : IL${i - 1}<T>, IR${i - 1}<T> {}")
            sb.AppendLine("    public interface IR$i<T> : IL${i - 1}<T>, IR${i - 1}<T> {}")
        }
        sb.AppendLine("    public class DeepDiamond : IL18<int>, IR18<int> {}")
        sb.AppendLine("    public class DualNullDiamond : IL4<string>, IR4<string?> {}")
        sb.AppendLine("}")

        using let fixture = CSharpFixture(sb.ToString(), assemblyName: "Diamond5144Lib")
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("Diamond5144Lib")!!
        let deepDiamond = RequireType(mod_, "Diamond5144.DeepDiamond")
        let dualNullDiamond = RequireType(mod_, "Diamond5144.DualNullDiamond")
        let iRootOpen = ResolveRefl(resolver, "Diamond5144.IRoot`1")

        // Without traversal-wide deduplication, 18-level diamond has 2^19 = 524,288 paths.
        // With deduplication, it finishes immediately and returns exactly 1 projection.
        let deepResults = MemberLookup
            .EnumerateConstructedTypeArgumentsThroughHierarchy(deepDiamond, iRootOpen)
            .ToArray()
        Assert.Single(deepResults)
        Assert.Equal(TypeSymbol.Int32, deepResults[0][0])

        // Distinct nullability instantiations (IRoot<string> vs IRoot<string?>) are both preserved.
        let dualResults = MemberLookup
            .EnumerateConstructedTypeArgumentsThroughHierarchy(dualNullDiamond, iRootOpen)
            .ToArray()
        Assert.Equal(2, dualResults.Length)
        Assert.Contains(dualResults, (args ImmutableArray[TypeSymbol]) -> !args[0].IsStatedNullable)
        Assert.Contains(dualResults, (args ImmutableArray[TypeSymbol]) -> args[0].IsStatedNullable)
    }

    @Fact
    func Round1_Finding4_HandleBackedGenericConstraints_EnforceNullabilityAwareVariance() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!

        let listDef = RequireWellKnown(set, "System.Collections.Generic.List`1")
        let iListDef = RequireWellKnown(set, "System.Collections.Generic.IList`1")
        let iEnumDef = RequireWellKnown(set, "System.Collections.Generic.IEnumerable`1")
        let iCompDef = RequireWellKnown(set, "System.Collections.Generic.IComparer`1")
        let nullableStr = NullableTypeSymbol.Get(TypeSymbol.String)

        let listStr = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let listNullStr = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](nullableStr))
        let iListStr = set.GetConstructed(iListDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let iListNullStr = set.GetConstructed(iListDef, ImmutableArray.Create[TypeSymbol](nullableStr))
        let iEnumStr = set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let iEnumNullStr = set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](nullableStr))
        let iCompStr = set.GetConstructed(iCompDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let iCompNullStr = set.GetConstructed(iCompDef, ImmutableArray.Create[TypeSymbol](nullableStr))

        // Invariant List<T> / IList<T>: List[string?] must NOT satisfy List[string] or IList[string].
        Assert.True(GSharpBinder.SatisfiesClassConstraint(listStr, listStr))
        Assert.False(GSharpBinder.SatisfiesClassConstraint(listNullStr, listStr))
        Assert.False(GSharpBinder.SatisfiesClassConstraint(listStr, listNullStr))
        Assert.True(GSharpBinder.SatisfiesClrInterfaceConstraint(listStr, iListStr, tp: nil))
        Assert.False(GSharpBinder.SatisfiesClrInterfaceConstraint(listNullStr, iListStr, tp: nil))
        Assert.False(GSharpBinder.SatisfiesClrInterfaceConstraint(listStr, iListNullStr, tp: nil))

        // Covariant IEnumerable<out T>: IEnumerable[string] -> IEnumerable[string?] ok, reverse rejected.
        Assert.True(GSharpBinder.SatisfiesClrInterfaceConstraint(iEnumStr, iEnumNullStr, tp: nil))
        Assert.False(GSharpBinder.SatisfiesClrInterfaceConstraint(iEnumNullStr, iEnumStr, tp: nil))

        // Contravariant IComparer<in T>: IComparer[string?] -> IComparer[string] ok, reverse rejected.
        Assert.True(GSharpBinder.SatisfiesClrInterfaceConstraint(iCompNullStr, iCompStr, tp: nil))
        Assert.False(GSharpBinder.SatisfiesClrInterfaceConstraint(iCompStr, iCompNullStr, tp: nil))
    }

    @Fact
    func Round1_Finding5_InheritedMetadataImplicitArrayConversion_WalksBaseTypes() {
        using let fixture = CSharpFixture(
            "namespace BaseOp5144 {\n" +
                "    public class BaseBox<T> {\n" +
                "        public static implicit operator T[](BaseBox<T> b) => System.Array.Empty<T>();\n" +
                "    }\n" +
                "    public class DerivedBox : BaseBox<int> {}\n" +
                "    public class UnrelatedBox {}\n" +
                "}\n",
            assemblyName: "BaseOp5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("BaseOp5144Lib")!!
        let derivedBox = RequireType(mod_, "BaseOp5144.DerivedBox")
        let unrelatedBox = RequireType(mod_, "BaseOp5144.UnrelatedBox")
        Assert.Null(derivedBox.ClrType)

        Assert.True(
            MemberLookupHandleQueries.HasMetadataImplicitArrayConversion(derivedBox, isSzArray: true, expectedRank: 1)
        )
        Assert.False(
            MemberLookupHandleQueries.HasMetadataImplicitArrayConversion(derivedBox, isSzArray: false, expectedRank: 2)
        )
        Assert.False(
            MemberLookupHandleQueries.HasMetadataImplicitArrayConversion(unrelatedBox, isSzArray: true, expectedRank: 1)
        )
    }

    @Fact
    func Round1_Finding6_HandleBackedSignatureReaders_PreserveTupleElementNames() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "using System.Collections.Generic;\n" +
                "namespace TupleNames5144 {\n" +
                "    public class NamedEnumerator {\n" +
                "        public bool MoveNext() => false;\n" +
                "        public (int Row, string Label) Current => default;\n" +
                "    }\n" +
                "    public class NamedHolder {\n" +
                "        public (int X, int Y) Point => default;\n" +
                "        public (string Key, int Count) PairField;\n" +
                "        public event EventHandler<(int Left, int Right)>? BoundsChanged;\n" +
                "        public List<(string Name, int Score)> GetScores((int Min, int Max) range) => new();\n" +
                "        public int this[(int Col, int Row) pos] => pos.Col + pos.Row;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "TupleNames5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("TupleNames5144Lib")!!
        let holderDef = RequireType(mod_, "TupleNames5144.NamedHolder")
        let enumDef = RequireType(mod_, "TupleNames5144.NamedEnumerator")
        let holderRefl = ResolveRefl(resolver, "TupleNames5144.NamedHolder")
        Assert.Null(holderDef.ClrType)
        Assert.Null(enumDef.ClrType)

        // Property: (int X, int Y)
        let propType = MemberLookup.GetClrPropertyTypeSymbol(holderDef, holderRefl.GetProperty("Point")!!)
        let propTuple = Assert.IsType[TupleTypeSymbol](propType)
        Assert.Equal([]string?{"X", "Y"}, propTuple.ElementNames)

        // Field: (string Key, int Count)
        let fieldType = MemberLookup.GetClrFieldTypeSymbol(holderDef, holderRefl.GetField("PairField")!!)
        let fieldTuple = Assert.IsType[TupleTypeSymbol](fieldType)
        Assert.Equal([]string?{"Key", "Count"}, fieldTuple.ElementNames)

        // Event: EventHandler<(int Left, int Right)>
        let evtType = MemberLookup.GetClrEventHandlerTypeSymbol(holderDef, holderRefl.GetEvent("BoundsChanged")!!)
        let evtCon = Assert.IsType[ConstructedMetadataTypeSymbol](evtType)
        let evtTuple = Assert.IsType[TupleTypeSymbol](evtCon.TypeArguments[0])
        Assert.Equal([]string?{"Left", "Right"}, evtTuple.ElementNames)

        // Method return: List<(string Name, int Score)> & parameter: (int Min, int Max)
        let getScoresMethod = holderRefl.GetMethod("GetScores")!!
        let retType = MemberLookup.GetClrMethodReturnTypeSymbol(holderDef, getScoresMethod)
        let retCon = Assert.IsType[ConstructedMetadataTypeSymbol](retType)
        let retTuple = Assert.IsType[TupleTypeSymbol](retCon.TypeArguments[0])
        Assert.Equal([]string?{"Name", "Score"}, retTuple.ElementNames)

        let paramType = MemberLookup.GetClrMethodParameterTypeSymbol(holderDef, getScoresMethod, 0)
        let paramTuple = Assert.IsType[TupleTypeSymbol](paramType)
        Assert.Equal([]string?{"Min", "Max"}, paramTuple.ElementNames)

        // Indexer parameter: (int Col, int Row)
        let idxProp = holderRefl.GetProperty("Item")!!
        let idxParamType = MemberLookup.GetIndexerParameterTypeSymbol(holderDef, idxProp, 0)
        let idxTuple = Assert.IsType[TupleTypeSymbol](idxParamType)
        Assert.Equal([]string?{"Col", "Row"}, idxTuple.ElementNames)

        // Enumerator Current: (int Row, string Label)
        let hasCurr = MemberLookupHandleQueries.TryGetMetadataEnumeratorElementType(enumDef, out var currType)
        Assert.True(hasCurr)
        let currTuple = Assert.IsType[TupleTypeSymbol](currType)
        Assert.Equal([]string?{"Row", "Label"}, currTuple.ElementNames)
    }

    // -------------------------------------------------------------------------
    // 7. Round-2 Copilot review regression tests (Findings 1–5)
    // -------------------------------------------------------------------------

    @Fact
    func Round2_Finding1_SliceOfNullableString_RejectedForCovariantIEnumerableOfNonNullString() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!
        let iEnumDef = RequireWellKnown(set, "System.Collections.Generic.IEnumerable`1")
        let nullableStr = NullableTypeSymbol.Get(TypeSymbol.String)
        let iEnumStr = set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let iEnumNullStr = set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](nullableStr))

        let sliceNullStr = SliceTypeSymbol.Get(nullableStr)
        let sliceStr = SliceTypeSymbol.Get(TypeSymbol.String)
        let fixedNullStr = ArrayTypeSymbol.Get(nullableStr, 3)

        let okSliceShape = MemberLookupHandleQueries.TryGetImportedArrayShape(
            sliceNullStr,
            out var sliceRank,
            out var sliceIsSz,
            out var sliceElem
        )
        Assert.True(okSliceShape)
        Assert.Equal(1, sliceRank)
        Assert.True(sliceIsSz)
        Assert.NotNull(sliceElem)
        Assert.True(sliceElem.IsStatedNullable)

        // []string? and [3]string? must NOT satisfy IEnumerable[string] (covariant non-null element).
        Assert.False(GSharpBinder.SatisfiesClrInterfaceConstraint(sliceNullStr, iEnumStr, tp: nil))
        Assert.False(GSharpBinder.SatisfiesClrInterfaceConstraint(fixedNullStr, iEnumStr, tp: nil))
        Assert.True(GSharpBinder.SatisfiesClrInterfaceConstraint(sliceNullStr, iEnumNullStr, tp: nil))
        Assert.True(GSharpBinder.SatisfiesClrInterfaceConstraint(sliceStr, iEnumStr, tp: nil))
        Assert.True(GSharpBinder.SatisfiesClrInterfaceConstraint(sliceStr, iEnumNullStr, tp: nil))
    }

    @Fact
    func Round2_Finding2_AsyncAndSyncEnumerators_ApplyCurrentAndGetEnumeratorNullability() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System.Collections.Generic;\n" +
                "using System.Threading;\n" +
                "using System.Threading.Tasks;\n" +
                "namespace AsyncEnumNull5144 {\n" +
                "    public class NullableCurrentAsyncEnumerator {\n" +
                "        public string? Current => null;\n" +
                "        public ValueTask<bool> MoveNextAsync() => new ValueTask<bool>(false);\n" +
                "    }\n" +
                "    public class PatternNullableCurrentStream {\n" +
                "        public NullableCurrentAsyncEnumerator GetAsyncEnumerator() => new();\n" +
                "    }\n" +
                "    public class GenericAsyncEnumerator<T> {\n" +
                "        public T Current => default!;\n" +
                "        public ValueTask<bool> MoveNextAsync() => new ValueTask<bool>(false);\n" +
                "    }\n" +
                "    public class PatternGenericArgNullStream {\n" +
                "        public GenericAsyncEnumerator<string?> GetAsyncEnumerator() => new();\n" +
                "    }\n" +
                "    public class InterfaceNullStream : IAsyncEnumerable<string?> {\n" +
                "        public IAsyncEnumerator<string?> GetAsyncEnumerator(CancellationToken ct = default) => null!;\n" +
                "    }\n" +
                "    public class SyncNullableEnumerator {\n" +
                "        public bool MoveNext() => false;\n" +
                "        public string? Current => null;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "AsyncEnumNull5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("AsyncEnumNull5144Lib")!!
        let patternStream = RequireType(mod_, "AsyncEnumNull5144.PatternNullableCurrentStream")
        let patternGenStream = RequireType(mod_, "AsyncEnumNull5144.PatternGenericArgNullStream")
        let ifaceStream = RequireType(mod_, "AsyncEnumNull5144.InterfaceNullStream")
        let syncEnum = RequireType(mod_, "AsyncEnumNull5144.SyncNullableEnumerator")

        let okPattern = MemberLookup.TryGetAsyncEnumerableElementType(patternStream, out var patternElem)
        Assert.True(okPattern)
        Assert.NotNull(patternElem)
        Assert.True(patternElem.IsStatedNullable)

        let okPatternGen = MemberLookup.TryGetAsyncEnumerableElementType(patternGenStream, out var patternGenElem)
        Assert.True(okPatternGen)
        Assert.NotNull(patternGenElem)
        Assert.True(patternGenElem.IsStatedNullable)

        let okIface = MemberLookup.TryGetAsyncEnumerableElementType(ifaceStream, out var ifaceElem)
        Assert.True(okIface)
        Assert.NotNull(ifaceElem)
        Assert.True(ifaceElem.IsStatedNullable)

        let okSync = MemberLookupHandleQueries.TryGetMetadataEnumeratorElementType(syncEnum, out var syncElem)
        Assert.True(okSync)
        Assert.NotNull(syncElem)
        Assert.True(syncElem.IsStatedNullable)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func FunctionPointerMemberReaders_PreserveRefContracts(handles bool) {
        using let fixture = CSharpFixture(
            "namespace FnPtrContract5144 { public unsafe class Holder {" +
                "public delegate*<in int, out int, ref readonly int, ref readonly int> Field;" +
                "public delegate*<in int, out int, ref readonly int, ref readonly int> Property => null;" +
                "public delegate*<in int, out int, ref readonly int, ref readonly int> Method(" +
                "delegate*<in int, out int, ref readonly int, ref readonly int> p) => p;" +
                "} }",
            assemblyName: "FnPtrContract5144Lib",
            allowUnsafe: true
        )
        using let mode = MetadataModel.Override(if handles { MetadataModelMode.Handles } else { MetadataModelMode.Mlc })
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let reflection = ResolveRefl(resolver, "FnPtrContract5144.Holder")
        let receiver TypeSymbol = if handles {
            RequireType(resolver.ImageSet!!.FindModule("FnPtrContract5144Lib")!!, "FnPtrContract5144.Holder")
        } else {
            ImportedTypeSymbol.Get(reflection)
        }
        let method = reflection.GetMethod("Method")!!
        let results = []TypeSymbol{
            MemberLookup.GetClrFieldTypeSymbol(receiver, reflection.GetField("Field")!!),
            MemberLookup.GetClrPropertyTypeSymbol(receiver, reflection.GetProperty("Property")!!),
            MemberLookup.GetClrMethodReturnTypeSymbol(receiver, method),
            MemberLookup.GetClrMethodParameterTypeSymbol(receiver, method, 0)
        }
        for result in results {
            let pointer = Assert.IsType[FunctionPointerTypeSymbol](result)
            Assert.False(pointer.HasUnsupportedModifiers)
            Assert.Equal(RefKind.In, pointer.GetParameterRefKind(0))
            Assert.Equal(RefKind.Out, pointer.GetParameterRefKind(1))
            Assert.Equal(RefKind.RefReadOnly, pointer.GetParameterRefKind(2))
            Assert.Equal(RefKind.RefReadOnly, pointer.ReturnRefKind)
        }
    }

    @Fact
    func FunctionPointerMetadataProjection_PreservesUnsupportedModifiers() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!
        let modifier = set.GetTypeSymbol(set.TryResolveName("System.Runtime.CompilerServices.IsVolatile")!!)!!
        let refInt = ByRefTypeSymbol.Get(TypeSymbol.Int32)
        let modified = MetadataModifiedTypeSymbol(refInt, ImmutableArray.Create(MetadataCustomModifier(modifier, true)))
        let signature = MetadataFunctionPointerTypeSymbol(
            SignatureHeader(SignatureKind.Method, SignatureCallingConvention.Default, SignatureAttributes.None),
            1,
            TypeSymbol.Void,
            ImmutableArray.Create[TypeSymbol](modified)
        )
        let pointer = FunctionPointerTypeSymbol.GetManaged(ImmutableArray.Create[TypeSymbol](refInt), TypeSymbol.Void)
        let projected = FunctionPointerTypeSymbol.FromMetadataSignatureModifiers(pointer, signature)
        Assert.True(projected.HasUnsupportedModifiers)
    }

    @Fact
    func FunctionPointerSlotComparison_UsesRefContractsAcrossRepresentations() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!
        let inAttribute = set.GetTypeSymbol(set.TryResolveName("System.Runtime.InteropServices.InAttribute")!!)!!
        let outAttribute = set.GetTypeSymbol(set.TryResolveName("System.Runtime.InteropServices.OutAttribute")!!)!!
        let refInt = ByRefTypeSymbol.Get(TypeSymbol.Int32)
        let inRef = MetadataModifiedTypeSymbol(refInt, ImmutableArray.Create(MetadataCustomModifier(inAttribute, true)))
        let outRef = MetadataModifiedTypeSymbol(
            refInt,
            ImmutableArray.Create(MetadataCustomModifier(outAttribute, true))
        )
        let header = SignatureHeader(SignatureKind.Method, SignatureCallingConvention.Default, SignatureAttributes.None)
        let metadataIn = MetadataFunctionPointerTypeSymbol(header, 1, inRef, ImmutableArray.Create[TypeSymbol](inRef))
        let metadataOut = MetadataFunctionPointerTypeSymbol(header, 1, inRef, ImmutableArray.Create[TypeSymbol](outRef))
        let metadataRef = MetadataFunctionPointerTypeSymbol(header, 1, inRef, ImmutableArray.Create[TypeSymbol](refInt))
        let metadataWritableReturn = MetadataFunctionPointerTypeSymbol(
            header,
            1,
            refInt,
            ImmutableArray.Create[TypeSymbol](inRef)
        )
        let pointer = FunctionPointerTypeSymbol.GetManaged(ImmutableArray.Create[TypeSymbol](refInt), refInt)
        let sourceIn = pointer.WithRefKinds(ImmutableArray.Create(RefKind.In), RefKind.RefReadOnly)
        let sourceRef = pointer.WithRefKinds(ImmutableArray.Create(RefKind.Ref), RefKind.RefReadOnly)
        let sourceWritableReturn = pointer.WithRefKinds(ImmutableArray.Create(RefKind.In), RefKind.Ref)
        let same(TypeSymbol, TypeSymbol) -> bool = (a TypeSymbol, b TypeSymbol) -> object.ReferenceEquals(a, b)
        Assert.True(DeclarationBinderHandleQueries.FunctionPointersEquivalent(sourceIn, metadataIn, same))
        Assert.True(DeclarationBinderHandleQueries.FunctionPointersEquivalent(metadataIn, sourceIn, same))
        Assert.False(DeclarationBinderHandleQueries.FunctionPointersEquivalent(sourceRef, metadataIn, same))
        Assert.False(DeclarationBinderHandleQueries.FunctionPointersEquivalent(metadataOut, metadataRef, same))
        Assert.False(DeclarationBinderHandleQueries.FunctionPointersEquivalent(sourceWritableReturn, metadataIn, same))
        Assert.False(DeclarationBinderHandleQueries.FunctionPointersEquivalent(sourceIn, metadataWritableReturn, same))
        Assert.False(
            DeclarationBinderHandleQueries.FunctionPointersEquivalent(metadataIn, metadataWritableReturn, same)
        )
    }

    @Fact
    func FunctionPointerStructuralEquality_UsesRefContractsAcrossRepresentations() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!
        let outAttribute = set.GetTypeSymbol(set.TryResolveName("System.Runtime.InteropServices.OutAttribute")!!)!!
        let refInt = ByRefTypeSymbol.Get(TypeSymbol.Int32)
        let outRef = MetadataModifiedTypeSymbol(
            refInt,
            ImmutableArray.Create(MetadataCustomModifier(outAttribute, true))
        )
        let header = SignatureHeader(SignatureKind.Method, SignatureCallingConvention.Default, SignatureAttributes.None)
        let metadataOut = MetadataFunctionPointerTypeSymbol(
            header,
            1,
            refInt,
            ImmutableArray.Create[TypeSymbol](outRef)
        )
        let metadataRef = MetadataFunctionPointerTypeSymbol(
            header,
            1,
            refInt,
            ImmutableArray.Create[TypeSymbol](refInt)
        )
        let pointer = FunctionPointerTypeSymbol.GetManaged(ImmutableArray.Create[TypeSymbol](refInt), refInt)
        let sourceOut = pointer.WithRefKinds(ImmutableArray.Create(RefKind.Out), RefKind.Ref)
        let sourceRef = pointer.WithRefKinds(ImmutableArray.Create(RefKind.Ref), RefKind.Ref)
        Assert.True(MetadataAssignability.AreStructurallyEqual(set, sourceOut, metadataOut))
        Assert.False(MetadataAssignability.AreStructurallyEqual(set, sourceRef, metadataOut))
        Assert.False(MetadataAssignability.AreStructurallyEqual(set, metadataOut, sourceRef))
        Assert.False(MetadataAssignability.AreStructurallyEqual(set, metadataOut, metadataRef))
        Assert.False(MetadataAssignability.AreStructurallyEqual(set, metadataRef, metadataOut))
    }

    @Fact
    func Round2_Finding3_HandleBackedFunctionPointerSignatures_AdaptToFunctionPointerTypeSymbol() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace FnPtr5144 {\n" +
                "    public unsafe class FnPtrHolder {\n" +
                "        public delegate*<int, int> Callback;\n" +
                "        public delegate*<string?, int> NullableProp => null;\n" +
                "        public delegate* unmanaged[Cdecl]<int, void> UnmanagedMethod(delegate*<int, string?> p) => null;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "FnPtr5144Lib",
            allowUnsafe: true
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("FnPtr5144Lib")!!
        let holderDef = RequireType(mod_, "FnPtr5144.FnPtrHolder")
        let holderRefl = ResolveRefl(resolver, "FnPtr5144.FnPtrHolder")
        Assert.Null(holderDef.ClrType)

        let fieldType = MemberLookup.GetClrFieldTypeSymbol(holderDef, holderRefl.GetField("Callback")!!)
        let fieldFp = Assert.IsType[FunctionPointerTypeSymbol](fieldType)
        Assert.True(fieldFp.IsManaged)
        Assert.Single(fieldFp.ParameterTypes)
        Assert.Equal(TypeSymbol.Int32, fieldFp.ParameterTypes[0])
        Assert.Equal(TypeSymbol.Int32, fieldFp.ReturnType)

        let propType = MemberLookup.GetClrPropertyTypeSymbol(holderDef, holderRefl.GetProperty("NullableProp")!!)
        let propFp = Assert.IsType[FunctionPointerTypeSymbol](propType)
        Assert.True(propFp.IsManaged)
        Assert.Single(propFp.ParameterTypes)
        Assert.True(propFp.ParameterTypes[0].IsStatedNullable)
        Assert.Equal(TypeSymbol.Int32, propFp.ReturnType)

        let unmanMethod = holderRefl.GetMethod("UnmanagedMethod")!!
        let retType = MemberLookup.GetClrMethodReturnTypeSymbol(holderDef, unmanMethod)
        let retFp = Assert.IsType[FunctionPointerTypeSymbol](retType)
        Assert.False(retFp.IsManaged)
        Assert.Single(retFp.ParameterTypes)
        Assert.Equal(TypeSymbol.Int32, retFp.ParameterTypes[0])
        Assert.Equal(TypeSymbol.Void, retFp.ReturnType)

        let paramType = MemberLookup.GetClrMethodParameterTypeSymbol(holderDef, unmanMethod, 0)
        let paramFp = Assert.IsType[FunctionPointerTypeSymbol](paramType)
        Assert.True(paramFp.IsManaged)
        Assert.Single(paramFp.ParameterTypes)
        Assert.Equal(TypeSymbol.Int32, paramFp.ParameterTypes[0])
        Assert.True(paramFp.ReturnType.IsStatedNullable)

        // End-to-end binding of `h.Callback(1)` in handles mode.
        let source = "package FnPtrConsumer5144\n" +
            "import FnPtr5144\n" +
            "public unsafe func InvokeCallback(h FnPtrHolder) int32 -> h.Callback(1)\n"
        let program = BindProgram(source, resolver, assemblyName: "FnPtrConsumer5144")
        let errors = program.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error).ToArray()
        Assert.True(
            errors.Length == 0,
            "Failed to bind h.Callback(1): ${string.Join("; ", errors.Select((d Diagnostic) -> d.ToString()))}"
        )
    }

    @Fact
    func Round2_Finding4_BuiltInPrimitive_SatisfiesHandleBackedGenericInterfaceConstraint() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!

        let iComparableDef = RequireWellKnown(set, "System.IComparable`1")
        let iEnumDef = RequireWellKnown(set, "System.Collections.Generic.IEnumerable`1")
        let iCompInt = set.GetConstructed(iComparableDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let iCompStr = set.GetConstructed(iComparableDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let iEnumChar = set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Char))

        let tpT = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let importCtx = CompilationImportContext(set)
        let selfCompT = importCtx.GetConstructed(iComparableDef, ImmutableArray.Create[TypeSymbol](tpT))

        Assert.True(GSharpBinder.SatisfiesClrInterfaceConstraint(TypeSymbol.Int32, iCompInt, tp: nil))
        Assert.True(GSharpBinder.SatisfiesClrInterfaceConstraint(TypeSymbol.Int32, selfCompT, tp: tpT))
        Assert.False(GSharpBinder.SatisfiesClrInterfaceConstraint(TypeSymbol.Int32, iCompStr, tp: nil))
        Assert.True(GSharpBinder.SatisfiesClrInterfaceConstraint(TypeSymbol.String, iCompStr, tp: nil))
        Assert.True(GSharpBinder.SatisfiesClrInterfaceConstraint(TypeSymbol.String, iEnumChar, tp: nil))
        Assert.False(GSharpBinder.SatisfiesClrInterfaceConstraint(TypeSymbol.String, iCompInt, tp: nil))

        // Uninspectable candidate (legacy ImportedTypeSymbol with no handle-backed seeds) must NOT return a false definitive negative.
        let uninspectable = ImportedTypeSymbol.Get(typeof(int32))
        let handled = MemberLookupHandleQueries.TryCheckMetadataConstraintAssignability(uninspectable, iCompInt, out _)
        Assert.False(handled)
    }

    @Fact
    func Round2_Finding5_UnnamedTuples_NormalizeToTupleTypeSymbol_WithoutTupleElementNamesAttribute() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System.Collections.Generic;\n" +
                "namespace UnnamedTuple5144 {\n" +
                "    public class TupleHolder {\n" +
                "        public (int, int) Pair => (1, 2);\n" +
                "        public List<(int, string?)> Items => new();\n" +
                "        public ((int, int), string) Deep => ((1, 2), \"ok\");\n" +
                "    }\n" +
                "}\n",
            assemblyName: "UnnamedTuple5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("UnnamedTuple5144Lib")!!
        let holderDef = RequireType(mod_, "UnnamedTuple5144.TupleHolder")
        let holderRefl = ResolveRefl(resolver, "UnnamedTuple5144.TupleHolder")
        Assert.Null(holderDef.ClrType)

        let pairType = MemberLookup.GetClrPropertyTypeSymbol(holderDef, holderRefl.GetProperty("Pair")!!)
        let pairTuple = Assert.IsType[TupleTypeSymbol](pairType)
        Assert.Equal(2, pairTuple.Arity)
        Assert.Equal(TypeSymbol.Int32, pairTuple.ElementTypes[0])
        Assert.Equal(TypeSymbol.Int32, pairTuple.ElementTypes[1])

        let itemsType = MemberLookup.GetClrPropertyTypeSymbol(holderDef, holderRefl.GetProperty("Items")!!)
        let itemsCon = Assert.IsType[ConstructedMetadataTypeSymbol](itemsType)
        let elemTuple = Assert.IsType[TupleTypeSymbol](itemsCon.TypeArguments[0])
        Assert.Equal(TypeSymbol.Int32, elemTuple.ElementTypes[0])
        Assert.True(elemTuple.ElementTypes[1].IsStatedNullable)

        let deepType = MemberLookup.GetClrPropertyTypeSymbol(holderDef, holderRefl.GetProperty("Deep")!!)
        let deepTuple = Assert.IsType[TupleTypeSymbol](deepType)
        let innerTuple = Assert.IsType[TupleTypeSymbol](deepTuple.ElementTypes[0])
        Assert.Equal(2, innerTuple.Arity)
        Assert.Equal(TypeSymbol.String, deepTuple.ElementTypes[1])

        // End-to-end deconstruction `let (x, y) = holder.Pair` in handles mode.
        let source = "package UnnamedTupleConsumer5144\n" +
            "import UnnamedTuple5144\n" +
            "public func SumPair(h TupleHolder) int32 {\n" +
            "    let (x, y) = h.Pair\n" +
            "    return x + y\n" +
            "}\n"
        let program = BindProgram(source, resolver, assemblyName: "UnnamedTupleConsumer5144")
        let errors = program.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error).ToArray()
        Assert.True(
            errors.Length == 0,
            "Failed to bind tuple deconstruction: ${string.Join("; ", errors.Select((d Diagnostic) -> d.ToString()))}"
        )
    }

    // -------------------------------------------------------------------------
    // 8. Round-3 Copilot review regression tests (Findings 1–6)
    // -------------------------------------------------------------------------

    @Fact
    func Round3_Finding1_MetadataArray_MatchesSourceSlice_InSameConstraintType() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!
        let nullableStr = NullableTypeSymbol.Get(TypeSymbol.String)

        let metaSzStr = set.GetArray(TypeSymbol.String)
        let metaSzNullStr = set.GetArray(nullableStr)
        let metaNonSzStr = set.GetNonVectorArray(TypeSymbol.String)
        let sourceSliceStr = SliceTypeSymbol.Get(TypeSymbol.String)
        let sourceSliceNullStr = SliceTypeSymbol.Get(nullableStr)

        Assert.True(GSharpBinder.SameConstraintType(metaSzStr, sourceSliceStr))
        Assert.True(GSharpBinder.SameConstraintType(sourceSliceStr, metaSzStr))
        Assert.True(GSharpBinder.SameConstraintType(metaSzNullStr, sourceSliceNullStr))
        Assert.False(GSharpBinder.SameConstraintType(metaSzNullStr, sourceSliceStr))
        Assert.False(GSharpBinder.SameConstraintType(metaSzStr, sourceSliceNullStr))
        Assert.False(GSharpBinder.SameConstraintType(metaNonSzStr, sourceSliceStr))
    }

    @Fact
    func Round3_Finding2_MetadataArrayOfSourceTuple_PreservesValueTupleInReflectionBridge() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!
        let program = BindProgram(
            "package LocalTupleArr5144\npublic class LocalItem { public var X int32 }\n",
            resolver
        )
        let localItem = program.Structs.Single((s StructSymbol) -> s.Name == "LocalItem")
        let importCtx = CompilationImportContext(set)

        let tupleSym = TupleTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](localItem, localItem),
            ImmutableArray.Create[string?]("Left", "Right")
        )
        let metaTupleArr = importCtx.GetArray(tupleSym)
        Assert.Null(metaTupleArr.ClrType)

        let bridged = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            metaTupleArr,
            resolver,
            allowSymbolicErasure: true
        )
        Assert.NotNull(bridged)
        let nonNullBridged = bridged!!
        Assert.True(nonNullBridged.IsSZArray)
        let elemClr = nonNullBridged.GetElementType()
        Assert.NotNull(elemClr)
        let nonNullElem = elemClr!!
        Assert.True(nonNullElem.IsGenericType)
        Assert.Equal("System.ValueTuple`2", nonNullElem.GetGenericTypeDefinition().FullName)

        let erasedOk = MemberLookup.TryProjectErasedClrType(metaTupleArr, out var erased)
        Assert.True(erasedOk)
        Assert.NotNull(erased)
        Assert.True(erased.IsSZArray)
        Assert.Equal("System.ValueTuple`2", erased.GetElementType()!!.GetGenericTypeDefinition().FullName)
    }

    @Fact
    func Round3_Finding3_MixedRepresentation_HandleBackedListNullableString_RejectedForLegacyIListString() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!
        let listDef = RequireWellKnown(set, "System.Collections.Generic.List`1")
        let nullableStr = NullableTypeSymbol.Get(TypeSymbol.String)
        let metaListStr = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let metaListNullStr = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](nullableStr))

        let legacyIListStr = ImportedTypeSymbol.GetConstructed(
            typeof(IList[string]),
            typeof(IList[_]),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
        )
        let legacyIListNullStr = ImportedTypeSymbol.GetConstructed(
            typeof(IList[string]),
            typeof(IList[_]),
            ImmutableArray.Create[TypeSymbol](nullableStr)
        )
        let legacyIEnumNullStr = ImportedTypeSymbol.GetConstructed(
            typeof(IEnumerable[string]),
            typeof(IEnumerable[_]),
            ImmutableArray.Create[TypeSymbol](nullableStr)
        )

        Assert.Null(metaListNullStr.ClrType)
        Assert.NotNull(legacyIListStr.ClrType)
        Assert.False(GSharpBinder.SatisfiesClrInterfaceConstraint(metaListNullStr, legacyIListStr, tp: nil))
        Assert.True(GSharpBinder.SatisfiesClrInterfaceConstraint(metaListStr, legacyIListStr, tp: nil))
        Assert.False(GSharpBinder.SatisfiesClrInterfaceConstraint(metaListStr, legacyIListNullStr, tp: nil))
        Assert.True(GSharpBinder.SatisfiesClrInterfaceConstraint(metaListStr, legacyIEnumNullStr, tp: nil))
    }

    @Fact
    func Round3_Finding4_TupleWithHandleBackedElements_SatisfiesIEquatableSelfConstraint() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!

        let dateTimeMeta = RequireWellKnown(set, "System.DateTime")
        let iEquatableDef = RequireWellKnown(set, "System.IEquatable`1")
        Assert.Null(dateTimeMeta.ClrType)

        let tuplePair = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](dateTimeMeta, dateTimeMeta))
        Assert.Null(tuplePair.ClrType)

        let tpT = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let importCtx = CompilationImportContext(set)
        let selfEqT = importCtx.GetConstructed(iEquatableDef, ImmutableArray.Create[TypeSymbol](tpT))
        let eqInt = set.GetConstructed(iEquatableDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))

        Assert.True(GSharpBinder.SatisfiesClrInterfaceConstraint(tuplePair, selfEqT, tp: tpT))
        Assert.False(GSharpBinder.SatisfiesClrInterfaceConstraint(tuplePair, eqInt, tp: nil))
    }

    @Fact
    func Round3_Finding5_VolatileFieldWithCompilationOwnedNamedTuple_DoesNotThrowEnsureSetOwned() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System.Collections.Generic;\n" +
                "namespace VolatileTuple5144 {\n" +
                "    public class VolatileBox<T> {\n" +
                "        public volatile List<(T X, T Y)>? Items;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "VolatileTuple5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod_ = set.FindModule("VolatileTuple5144Lib")!!
        let boxDef = RequireType(mod_, "VolatileTuple5144.VolatileBox`1")
        Assert.Null(boxDef.ClrType)

        let program = BindProgram("package LocalVol5144\npublic class LocalPayload { public var Id int32 }\n", resolver)
        let localPayload = program.Structs.Single((s StructSymbol) -> s.Name == "LocalPayload")
        let importCtx = CompilationImportContext(set)
        let boxLocal = importCtx.GetConstructed(boxDef, ImmutableArray.Create[TypeSymbol](localPayload))

        let boxOpenRefl = ResolveRefl(resolver, "VolatileTuple5144.VolatileBox`1")
        let itemsFieldRefl = boxOpenRefl.MakeGenericType(ResolveRefl(resolver, "System.Object")).GetField("Items")!!

        // Semantic field read strips volatile modreq and preserves named tuple over LocalPayload without throwing.
        let fieldSym = MemberLookup.GetClrFieldTypeSymbol(boxLocal, itemsFieldRefl)
        Assert.True(fieldSym.IsStatedNullable)
        let hasList = fieldSym.TryGetReferenceNullableUnderlying(out var listSym)
        Assert.True(hasList)
        let listCon = Assert.IsType[ConstructedMetadataTypeSymbol](listSym)
        let elemTuple = Assert.IsType[TupleTypeSymbol](listCon.TypeArguments[0])
        Assert.Equal([]string?{"X", "Y"}, elemTuple.ElementNames)
        Assert.Equal(localPayload, elemTuple.ElementTypes[0])
        Assert.Equal(localPayload, elemTuple.ElementTypes[1])

        // Rebuilding with preserveModifiers: true routes through CompilationImportContext (never throws EnsureSetOwned).
        let rawMetaField = boxDef.MemberIndex.GetFields("Items")[0]
        let rawApplied = MetadataNullability.ApplyFieldType(
            rawMetaField,
            ImmutableArray.Create[TypeSymbol](localPayload),
            importCtx
        )
        let preserved = MemberLookupHandleQueries.ApplyMetadataTupleElementNames(
            set,
            rawApplied,
            rawMetaField.FieldType,
            ImmutableArray.Create[string?]("X", "Y"),
            importCtx,
            preserveModifiers: true
        )
        Assert.IsType[MetadataModifiedTypeSymbol](preserved)
    }

    @Fact
    func Round3_Finding6_RefReadOnlyIndexerAndMethodReturn_SurfaceAsByRefTypeSymbol_AndAutoDereference() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace RefReadOnly5144 {\n" +
                "    public class RefReadOnlyHolder<T> {\n" +
                "        private readonly T[] _data = new T[4];\n" +
                "        public ref readonly T this[int index] => ref _data[index];\n" +
                "        public ref readonly T Peek(in T fallback) => ref _data[0];\n" +
                "    }\n" +
                "}\n",
            assemblyName: "RefReadOnly5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod_ = set.FindModule("RefReadOnly5144Lib")!!
        let holderDef = RequireType(mod_, "RefReadOnly5144.RefReadOnlyHolder`1")
        let holderInt = set.GetConstructed(holderDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        Assert.Null(holderInt.ClrType)

        let holderRefl = ResolveRefl(resolver, "RefReadOnly5144.RefReadOnlyHolder`1").MakeGenericType(
            ResolveRefl(resolver, "System.Int32")
        )
        let indexerProp = holderRefl.GetProperty("Item")!!
        let peekMethod = holderRefl.GetMethod("Peek")!!

        // Indexer, method return, and `in` parameter must surface as ByRefTypeSymbol (not MetadataModifiedTypeSymbol).
        let idxType = MemberLookup.GetClrPropertyTypeSymbol(holderInt, indexerProp)
        let idxByRef = Assert.IsType[ByRefTypeSymbol](idxType)
        Assert.Equal(TypeSymbol.Int32, idxByRef.PointeeType)

        let retType = MemberLookup.GetClrMethodReturnTypeSymbol(holderInt, peekMethod)
        let retByRef = Assert.IsType[ByRefTypeSymbol](retType)
        Assert.Equal(TypeSymbol.Int32, retByRef.PointeeType)

        let paramType = MemberLookup.GetClrMethodParameterTypeSymbol(holderInt, peekMethod, 0)
        let paramByRef = Assert.IsType[ByRefTypeSymbol](paramType)
        Assert.Equal(TypeSymbol.Int32, paramByRef.PointeeType)

        // ConversionClassifier.AutoDereferenceRefReturn must unwrap the ref-readonly indexer read to int32.
        let dummyParam = ParameterSymbol("h", holderInt)
        let rawRead = BoundClrIndexExpression(
            nil,
            BoundVariableExpression(nil, dummyParam),
            indexerProp,
            ImmutableArray.Create[BoundExpression](BoundLiteralExpression(nil, 0)),
            idxType
        )
        let dereferenced = ConversionClassifier.AutoDereferenceRefReturn(rawRead)
        Assert.IsType[BoundDereferenceExpression](dereferenced)
        Assert.Equal(TypeSymbol.Int32, dereferenced.Type)

        // End-to-end binding of ref-readonly indexer read and `in`-parameter call in handles mode.
        let source = "package RefReadOnlyConsumer5144\n" +
            "import RefReadOnly5144\n" +
            "public func ReadValues(h RefReadOnlyHolder[int32]) int32 {\n" +
            "    let a int32 = h[0]\n" +
            "    let b int32 = h.Peek(a)\n" +
            "    return a + b\n" +
            "}\n"
        let program = BindProgram(source, resolver, assemblyName: "RefReadOnlyConsumer5144")
        let errors = program.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error).ToArray()
        Assert.True(
            errors.Length == 0,
            "Failed to bind ref-readonly reads: ${string.Join("; ", errors.Select((d Diagnostic) -> d.ToString()))}"
        )
    }

    // -------------------------------------------------------------------------
    // 9. Round-4 Copilot review regression tests (Findings 1–3)
    // -------------------------------------------------------------------------

    @Fact
    func Round4_Finding1_CrossRepresentationLeaf_MetadataListDateTime_SatisfiesLegacyIListDateTime() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!

        let listDef = RequireWellKnown(set, "System.Collections.Generic.List`1")
        let dateTimeMeta = RequireWellKnown(set, "System.DateTime")
        let guidMeta = RequireWellKnown(set, "System.Guid")
        Assert.Null(dateTimeMeta.ClrType)

        let legacyDateTime = ImportedTypeSymbol.Get(typeof(DateTime))
        let legacyGuid = ImportedTypeSymbol.Get(typeof(Guid))
        Assert.NotNull(legacyDateTime.ClrType)

        Assert.True(GSharpBinder.SameConstraintType(dateTimeMeta, legacyDateTime))
        Assert.True(GSharpBinder.SameConstraintType(legacyDateTime, dateTimeMeta))
        Assert.False(GSharpBinder.SameConstraintType(dateTimeMeta, legacyGuid))
        Assert.False(GSharpBinder.SameConstraintType(guidMeta, legacyDateTime))

        let metaListDateTime = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](dateTimeMeta))
        let legacyIListDateTime = ImportedTypeSymbol.GetConstructed(
            typeof(IList[DateTime]),
            typeof(IList[_]),
            ImmutableArray.Create[TypeSymbol](legacyDateTime)
        )
        let legacyIListGuid = ImportedTypeSymbol.GetConstructed(
            typeof(IList[Guid]),
            typeof(IList[_]),
            ImmutableArray.Create[TypeSymbol](legacyGuid)
        )

        Assert.True(GSharpBinder.SatisfiesClrInterfaceConstraint(metaListDateTime, legacyIListDateTime, tp: nil))
        Assert.False(GSharpBinder.SatisfiesClrInterfaceConstraint(metaListDateTime, legacyIListGuid, tp: nil))
    }

    @Fact
    func Round4_Finding2_CrossRepresentationGeneric_MetadataListOfString_MatchesLegacyListOfString_AndNestedIList() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!

        let listDef = RequireWellKnown(set, "System.Collections.Generic.List`1")
        let nullableStr = NullableTypeSymbol.Get(TypeSymbol.String)

        let metaListStr = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let metaListNullStr = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](nullableStr))
        let legacyListStr = ImportedTypeSymbol.GetConstructed(
            typeof(List[string]),
            typeof(List[_]),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
        )

        Assert.Null(metaListStr.ClrType)
        Assert.NotNull(legacyListStr.ClrType)
        Assert.True(GSharpBinder.SameConstraintType(metaListStr, legacyListStr))
        Assert.True(GSharpBinder.SameConstraintType(legacyListStr, metaListStr))
        Assert.False(GSharpBinder.SameConstraintType(metaListNullStr, legacyListStr))

        // Nested mixed constraint: handle-backed List[List[string]] vs reflected IList<List<string>>.
        let metaListOfListStr = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](metaListStr))
        let metaListOfListNullStr = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](metaListNullStr))
        let legacyIListOfListStr = ImportedTypeSymbol.GetConstructed(
            typeof(IList[List[string]]),
            typeof(IList[_]),
            ImmutableArray.Create[TypeSymbol](legacyListStr)
        )

        Assert.True(GSharpBinder.SatisfiesClrInterfaceConstraint(metaListOfListStr, legacyIListOfListStr, tp: nil))
        Assert.False(GSharpBinder.SatisfiesClrInterfaceConstraint(metaListOfListNullStr, legacyIListOfListStr, tp: nil))
    }

    @Fact
    func Round4_Finding3_DualTupleInterfaceImpl_ExactDeclaringContext_SelectsMatchingTupleInterface() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace DualTupleIface5144 {\n" +
                "    public interface IBox<T> {\n" +
                "        T Value { get; }\n" +
                "    }\n" +
                "    public class DualTupleBox : IBox<(DateTime, DateTime)>, IBox<(Guid, Guid)> {\n" +
                "        (DateTime, DateTime) IBox<(DateTime, DateTime)>.Value => default;\n" +
                "        (Guid, Guid) IBox<(Guid, Guid)>.Value => default;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "DualTupleIface5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod_ = set.FindModule("DualTupleIface5144Lib")!!
        let dualBoxDef = RequireType(mod_, "DualTupleIface5144.DualTupleBox")
        let dateTimeMeta = RequireWellKnown(set, "System.DateTime")
        let guidMeta = RequireWellKnown(set, "System.Guid")
        Assert.Null(dualBoxDef.ClrType)
        Assert.Null(dateTimeMeta.ClrType)
        Assert.Null(guidMeta.ClrType)

        let iBoxOpen = ResolveRefl(resolver, "DualTupleIface5144.IBox`1")
        let vt2Open = ResolveRefl(resolver, "System.ValueTuple`2")
        let reflDateTime = ResolveRefl(resolver, "System.DateTime")
        let reflGuid = ResolveRefl(resolver, "System.Guid")
        let dtTupleRefl = vt2Open.MakeGenericType(reflDateTime, reflDateTime)
        let guidTupleRefl = vt2Open.MakeGenericType(reflGuid, reflGuid)

        let iBoxDtProp = iBoxOpen.MakeGenericType(dtTupleRefl).GetProperty("Value")!!
        let iBoxGuidProp = iBoxOpen.MakeGenericType(guidTupleRefl).GetProperty("Value")!!

        let dtResult = MemberLookup.GetClrPropertyTypeSymbol(dualBoxDef, iBoxDtProp)
        let dtTuple = Assert.IsType[TupleTypeSymbol](dtResult)
        Assert.True(DeclarationBinderHandleQueries.AreSameImportedType(dateTimeMeta, dtTuple.ElementTypes[0]))
        Assert.True(DeclarationBinderHandleQueries.AreSameImportedType(dateTimeMeta, dtTuple.ElementTypes[1]))

        // Second interface (Guid, Guid) must NOT fall through to loose fallback and return (DateTime, DateTime).
        let guidResult = MemberLookup.GetClrPropertyTypeSymbol(dualBoxDef, iBoxGuidProp)
        let guidTuple = Assert.IsType[TupleTypeSymbol](guidResult)
        Assert.True(DeclarationBinderHandleQueries.AreSameImportedType(guidMeta, guidTuple.ElementTypes[0]))
        Assert.True(DeclarationBinderHandleQueries.AreSameImportedType(guidMeta, guidTuple.ElementTypes[1]))
    }

    @Fact
    func Round5_Finding1_CrossMvidOverloads_DisambiguateByFullSignature_NeverByTokenOrFirstArity() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!

        // 1. Overloaded indexers with identical parameter count (this[int] vs this[string]) across
        //    reference-assembly metadata (System.Text.RegularExpressions ref) vs host runtime reflection (impl).
        let groupColMeta = RequireWellKnown(set, "System.Text.RegularExpressions.GroupCollection")
        Assert.Null(groupColMeta.ClrType)
        let hostGroupCol = typeof(System.Text.RegularExpressions.GroupCollection)
        let intIndexer = hostGroupCol.GetProperty("Item", []Type{typeof(int32)})!!
        let strIndexer = hostGroupCol.GetProperty("Item", []Type{typeof(string)})!!
        let groupColMvid = groupColMeta.Module.Reader.GetGuid(groupColMeta.Module.Reader.GetModuleDefinition().Mvid)
        Assert.NotEqual(groupColMvid, intIndexer.Module.ModuleVersionId)

        let intParam = MemberLookup.GetIndexerParameterTypeSymbol(groupColMeta, intIndexer, 0)
        let strParam = MemberLookup.GetIndexerParameterTypeSymbol(groupColMeta, strIndexer, 0)
        Assert.Equal(TypeSymbol.Int32, intParam)
        Assert.Equal(TypeSymbol.String, strParam)

        // 2. Overloaded methods with identical parameter count (Append(int) vs Append(string?)) across MVIDs.
        let sbMeta = RequireWellKnown(set, "System.Text.StringBuilder")
        Assert.Null(sbMeta.ClrType)
        let hostSb = typeof(System.Text.StringBuilder)
        let appendInt = hostSb.GetMethod("Append", []Type{typeof(int32)})!!
        let appendStr = hostSb.GetMethod("Append", []Type{typeof(string)})!!
        let sbMvid = sbMeta.Module.Reader.GetGuid(sbMeta.Module.Reader.GetModuleDefinition().Mvid)
        Assert.NotEqual(sbMvid, appendInt.Module.ModuleVersionId)

        let appendIntParam = MemberLookup.GetClrMethodParameterTypeSymbol(sbMeta, appendInt, 0)
        let appendStrParam = MemberLookup.GetClrMethodParameterTypeSymbol(sbMeta, appendStr, 0)
        Assert.Equal(TypeSymbol.Int32, appendIntParam)
        Assert.True(appendStrParam.IsStatedNullable)
        Assert.Equal(TypeSymbol.String, appendStrParam.UnwrapAnyNullability())
    }

    @Fact
    func Round5_Finding2_NonCanonicalValueTupleRest_RetainsConstructedMetadataTypeSymbol() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace NonCanonTuple5144 {\n" +
                "    public sealed class Holder {\n" +
                "        public ValueTuple<int, int, int, int, int, int, int, DateTime> NonCanon => default;\n" +
                "        public (int, int, int, int, int, int, int, DateTime) Canonical => default;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "NonCanonTuple5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod_ = set.FindModule("NonCanonTuple5144Lib")!!
        let holderMeta = RequireType(mod_, "NonCanonTuple5144.Holder")
        let holderRefl = ResolveRefl(resolver, "NonCanonTuple5144.Holder")

        let nonCanonSym = MemberLookup.GetClrPropertyTypeSymbol(holderMeta, holderRefl.GetProperty("NonCanon")!!)
        let nonCanonCon = Assert.IsType[ConstructedMetadataTypeSymbol](nonCanonSym)
        Assert.Equal("System.ValueTuple`8", nonCanonCon.Definition.FullName)
        Assert.Equal(8, nonCanonCon.TypeArguments.Length)
        Assert.True(MemberLookupHandleQueries.GetValueTupleElementTypes(nonCanonCon).IsEmpty)

        // Canonical 8-element tuple (TRest = ValueTuple<DateTime>) still normalizes to TupleTypeSymbol.
        let canonSym = MemberLookup.GetClrPropertyTypeSymbol(holderMeta, holderRefl.GetProperty("Canonical")!!)
        let canonTuple = Assert.IsType[TupleTypeSymbol](canonSym)
        Assert.Equal(8, canonTuple.ElementTypes.Length)
    }

    @Fact
    func Round5_Finding3_DeepValueTupleChainExceedingWalkDepth_ReturnsFalseInsteadOfTruncating() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!

        let vt2 = RequireWellKnown(set, "System.ValueTuple`2")
        let vt8 = RequireWellKnown(set, "System.ValueTuple`8")

        // Build a 65-level nested ValueTuple<..., TRest> chain (65 * 7 + 2 = 457 elements > MaxTypeWalkDepth 64).
        var current TypeSymbol = set.GetConstructed(
            vt2,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.Int32)
        )
        for var i = 0; i < 65; i++ {
            current = set.GetConstructed(
                vt8,
                ImmutableArray.Create[TypeSymbol](
                    TypeSymbol.Int32,
                    TypeSymbol.Int32,
                    TypeSymbol.Int32,
                    TypeSymbol.Int32,
                    TypeSymbol.Int32,
                    TypeSymbol.Int32,
                    TypeSymbol.Int32,
                    current
                )
            )
        }
        Assert.True(MemberLookupHandleQueries.GetValueTupleElementTypes(current).IsEmpty)

        // A valid 9-element chain (1 level of nesting) still flattens cleanly with all 9 elements.
        let nineTuple = set.GetConstructed(
            vt8,
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                set.GetConstructed(vt2, ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Bool))
            )
        )
        let flatNine = MemberLookupHandleQueries.GetValueTupleElementTypes(nineTuple)
        Assert.Equal(9, flatNine.Length)
        Assert.Equal(TypeSymbol.String, flatNine[7])
        Assert.Equal(TypeSymbol.Bool, flatNine[8])
    }

    @Fact
    func Round5_Finding4_TryProjectErasedClrType_ThreadsReferenceResolver_ForReferenceOnlyMetadataTypes() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace RefOnly5144 {\n" +
                "    public sealed class RefOnlyWidget {\n" +
                "        public int Code;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "RefOnly5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod_ = set.FindModule("RefOnly5144Lib")!!
        let widgetMeta = RequireType(mod_, "RefOnly5144.RefOnlyWidget")
        Assert.Null(widgetMeta.ClrType)

        // Without resolver, reference-only assembly cannot be found; with resolver, it projects cleanly.
        Assert.False(MemberLookup.TryProjectErasedClrType(widgetMeta, out _))
        Assert.True(MemberLookup.TryProjectErasedClrType(widgetMeta, resolver, out var projected))
        Assert.Equal("RefOnly5144.RefOnlyWidget", projected.FullName)

        // Recursive containers (slice, tuple) also preserve the threaded resolver.
        let sliceOfWidget = SliceTypeSymbol.Get(widgetMeta)
        Assert.True(MemberLookup.TryProjectErasedClrType(sliceOfWidget, resolver, out var projectedArr))
        Assert.True(projectedArr.IsSZArray)
        Assert.Equal("RefOnly5144.RefOnlyWidget", projectedArr.GetElementType()?.FullName)

        let tupleOfWidget = TupleTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](widgetMeta, TypeSymbol.Int32),
            ImmutableArray.Create[string?](nil, nil)
        )
        Assert.True(MemberLookup.TryProjectErasedClrType(tupleOfWidget, resolver, out var projectedTuple))
        Assert.True(projectedTuple.IsGenericType)
        Assert.Equal("System.ValueTuple`2", projectedTuple.GetGenericTypeDefinition().FullName)
        Assert.Equal("RefOnly5144.RefOnlyWidget", projectedTuple.GetGenericArguments()[0].FullName)
    }

    @Fact
    func Round5_Finding5_HandleBackedTuple_ExactProjection_AndConcreteNullableSurface() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!
        let dateTimeMeta = RequireWellKnown(set, "System.DateTime")
        Assert.Null(dateTimeMeta.ClrType)

        let dtTuple = TupleTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](dateTimeMeta, dateTimeMeta),
            ImmutableArray.Create[string?](nil, nil)
        )
        Assert.Null(dtTuple.ClrType)
        Assert.True(MemberLookupHandleQueries.ContainsHandleBackedSymbol(dtTuple))
        Assert.True(MemberLookupHandleQueries.HasImportedClrMemberSurface(dtTuple))
        Assert.True(MemberLookupHandleQueries.HasImportedClrMemberSurface(NullableTypeSymbol.Get(dtTuple)))

        // Exact reflection projection (allowSymbolicErasure: false) succeeds for concrete imported tuple elements.
        Assert.True(
            MemberLookupHandleQueries.TryGetReflectionType(
                dtTuple,
                resolver,
                out var exactClr,
                allowSymbolicErasure: false
            )
        )
        Assert.Equal("System.ValueTuple`2", exactClr.GetGenericTypeDefinition().FullName)
        Assert.Equal("System.DateTime", exactClr.GetGenericArguments()[0].FullName)
        Assert.Equal("System.DateTime", exactClr.GetGenericArguments()[1].FullName)

        // Source-bearing tuple (DateTime, LocalStruct) retains its safeguards: not concrete imported surface,
        // refuses exact projection, and erases cleanly to ValueTuple<DateTime, object> when erasure is allowed.
        let program = BindProgram(
            "package LocalTuple5144\npublic struct Local5144 { public var Value int32 }\n",
            resolver
        )
        let localStruct = program.Structs.Single((s StructSymbol) -> s.Name == "Local5144")
        let mixedTuple = TupleTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](dateTimeMeta, localStruct),
            ImmutableArray.Create[string?](nil, nil)
        )
        Assert.True(MemberLookupHandleQueries.ContainsHandleBackedSymbol(mixedTuple))
        Assert.False(MemberLookupHandleQueries.HasImportedClrMemberSurface(mixedTuple))
        Assert.False(
            MemberLookupHandleQueries.TryGetReflectionType(mixedTuple, resolver, out _, allowSymbolicErasure: false)
        )
        Assert.True(
            MemberLookupHandleQueries.TryGetReflectionType(
                mixedTuple,
                resolver,
                out var erasedMixedClr,
                allowSymbolicErasure: true
            )
        )
        Assert.Equal("System.ValueTuple`2", erasedMixedClr.GetGenericTypeDefinition().FullName)
        Assert.Equal("System.DateTime", erasedMixedClr.GetGenericArguments()[0].FullName)
        Assert.Equal("System.Object", erasedMixedClr.GetGenericArguments()[1].FullName)
    }

    @Fact
    func Round5_Finding6_UnsignedSpoofSystemLinqExpressions_IsNotTreatedAsExpressionTree() {
        using let spoof = CSharpFixture(
            "namespace System.Linq.Expressions {\n" + "    public class Expression<TDelegate> {}\n" + "}\n",
            assemblyName: "System.Linq.Expressions"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{spoof.AssemblyPath})
        let set = resolver.ImageSet!!

        // Locate the unsigned spoof module (empty PublicKeyToken) vs genuine BCL System.Linq.Expressions.
        var spoofMod MetadataModule? = nil
        for m in set.Modules {
            if string.Equals(m.Identity.Name, "System.Linq.Expressions", StringComparison.OrdinalIgnoreCase) &&
                m.Identity.PublicKeyToken.IsDefaultOrEmpty {
                spoofMod = m
                break
            }
        }
        Assert.NotNull(spoofMod)
        let spoofExprDef = RequireType(spoofMod!!, "System.Linq.Expressions.Expression`1")
        let spoofExprOfInt = set.GetConstructed(spoofExprDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        Assert.False(MemberLookupHandleQueries.TryGetMetadataExpressionTreeDelegateType(spoofExprOfInt, out _))

        // Genuine trusted BCL Expression<Func<int>> still unwraps.
        using let bclResolver = SampleReferences.CreateResolver()
        let bclSet = bclResolver.ImageSet!!
        let bclExprDef = RequireWellKnown(bclSet, "System.Linq.Expressions.Expression`1")
        let bclFunc1Def = RequireWellKnown(bclSet, "System.Func`1")
        let bclFuncInt = bclSet.GetConstructed(bclFunc1Def, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let bclExprOfFunc = bclSet.GetConstructed(bclExprDef, ImmutableArray.Create[TypeSymbol](bclFuncInt))
        Assert.True(
            MemberLookupHandleQueries.TryGetMetadataExpressionTreeDelegateType(bclExprOfFunc, out var unwrapped)
        )
        Assert.Same(bclFuncInt, unwrapped)
    }

    @Fact
    func Round5_Finding7_UnsignedSpoofSystemThreadingTasksExtensions_IsNotTreatedAsFrameworkTask() {
        using let spoof = CSharpFixture(
            "namespace System.Threading.Tasks {\n" +
                "    public class Task<TResult> {}\n" +
                "    public struct ValueTask<TResult> {}\n" +
                "}\n",
            assemblyName: "System.Threading.Tasks.Extensions"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{spoof.AssemblyPath})
        let set = resolver.ImageSet!!

        var spoofMod MetadataModule? = nil
        for m in set.Modules {
            if string.Equals(
                m.Identity.Name,
                "System.Threading.Tasks.Extensions",
                StringComparison.OrdinalIgnoreCase
            ) &&
                m.Identity.PublicKeyToken.IsDefaultOrEmpty {
                spoofMod = m
                break
            }
        }
        Assert.NotNull(spoofMod)
        let spoofTaskDef = RequireType(spoofMod!!, "System.Threading.Tasks.Task`1")
        let spoofValueTaskDef = RequireType(spoofMod!!, "System.Threading.Tasks.ValueTask`1")
        let spoofTaskInt = set.GetConstructed(spoofTaskDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let spoofValueTaskInt = set.GetConstructed(
            spoofValueTaskDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        Assert.False(MemberLookupHandleQueries.IsTaskShapedReturnImported(spoofTaskInt))
        Assert.False(MemberLookupHandleQueries.IsTaskShapedReturnImported(spoofValueTaskInt))

        // Genuine trusted BCL Task<int> and ValueTask<int> still match.
        using let bclResolver = SampleReferences.CreateResolver()
        let bclSet = bclResolver.ImageSet!!
        let bclTaskDef = RequireWellKnown(bclSet, "System.Threading.Tasks.Task`1")
        let bclValueTaskDef = RequireWellKnown(bclSet, "System.Threading.Tasks.ValueTask`1")
        Assert.True(
            MemberLookupHandleQueries.IsTaskShapedReturnImported(
                bclSet.GetConstructed(bclTaskDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
            )
        )
        Assert.True(
            MemberLookupHandleQueries.IsTaskShapedReturnImported(
                bclSet.GetConstructed(bclValueTaskDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
            )
        )
    }

    @Fact
    func Round5_Finding8_HandleBackedStaticMemberLookup_MatchesCollisionAwareEmittedNames() {
        using let fixture = CSharpFixture(
            "namespace KeywordStatic5144 {\n" +
                "    public static class KeywordMembers {\n" +
                "        public static int @switch => 42;\n" +
                "        public static int @func() => 1;\n" +
                "        public static int @return = 9;\n" +
                "    }\n" +
                "    public static class CollidingMembers {\n" +
                "        public static int @switch => 1;\n" +
                "        public static int switch_ => 2;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "KeywordStatic5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod_ = set.FindModule("KeywordStatic5144Lib")!!
        let kwMeta = RequireType(mod_, "KeywordStatic5144.KeywordMembers")
        let colMeta = RequireType(mod_, "KeywordStatic5144.CollidingMembers")
        let kwRefl = ResolveRefl(resolver, "KeywordStatic5144.KeywordMembers")
        let colRefl = ResolveRefl(resolver, "KeywordStatic5144.CollidingMembers")
        Assert.Null(kwMeta.ClrType)
        Assert.Null(colMeta.ClrType)

        Assert.True(BinderContext.ClrTypeExposesStaticMember(kwRefl, "switch_"))
        Assert.True(BinderContext.ClrTypeExposesStaticMember(kwRefl, "func_"))
        Assert.True(BinderContext.ClrTypeExposesStaticMember(kwRefl, "return_"))
        Assert.True(MemberLookupHandleQueries.ImportedTypeExposesStaticMember(kwMeta, "switch_"))
        Assert.True(MemberLookupHandleQueries.ImportedTypeExposesStaticMember(kwMeta, "func_"))
        Assert.True(MemberLookupHandleQueries.ImportedTypeExposesStaticMember(kwMeta, "return_"))
        Assert.False(MemberLookupHandleQueries.ImportedTypeExposesStaticMember(kwMeta, "missing_"))

        // Collision-aware escaping: when `switch_` already exists, `@switch` emits as `switch__`.
        Assert.True(BinderContext.ClrTypeExposesStaticMember(colRefl, "switch__"))
        Assert.True(MemberLookupHandleQueries.ImportedTypeExposesStaticMember(colMeta, "switch_"))
        Assert.True(MemberLookupHandleQueries.ImportedTypeExposesStaticMember(colMeta, "switch__"))
    }

    @Fact
    func Round6_Finding1_StandaloneValueTuple1_AndNonCanonicalRest_MatchCrossRepresentationConstraints() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!

        let vt1Def = RequireWellKnown(set, "System.ValueTuple`1")
        let vt8Def = RequireWellKnown(set, "System.ValueTuple`8")
        let listDef = RequireWellKnown(set, "System.Collections.Generic.List`1")
        let metaDateTime = RequireWellKnown(set, "System.DateTime")
        let metaGuid = RequireWellKnown(set, "System.Guid")
        let legacyDateTime = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(DateTime),
            NullabilityFreeReason.TypeStructure
        )
        let legacyGuid = TypeSymbol.FromClrTypeWithoutNullability(typeof(Guid), NullabilityFreeReason.TypeStructure)

        // 1. Standalone ValueTuple<DateTime> (1-element: cannot be flattened into TupleTypeSymbol).
        let metaVt1Dt = set.GetConstructed(vt1Def, ImmutableArray.Create[TypeSymbol](metaDateTime))
        let metaVt1Guid = set.GetConstructed(vt1Def, ImmutableArray.Create[TypeSymbol](metaGuid))
        let legacyVt1Dt = ImportedTypeSymbol.GetConstructed(
            typeof(ValueTuple[DateTime]),
            typeof(ValueTuple[_]),
            ImmutableArray.Create[TypeSymbol](legacyDateTime)
        )
        Assert.True(GSharpBinder.SameConstraintType(metaVt1Dt, legacyVt1Dt))
        Assert.True(GSharpBinder.SameConstraintType(legacyVt1Dt, metaVt1Dt))
        Assert.False(GSharpBinder.SameConstraintType(metaVt1Guid, legacyVt1Dt))

        let metaListVt1Dt = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](metaVt1Dt))
        let metaListVt1Guid = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](metaVt1Guid))
        let legacyIListVt1Dt = ImportedTypeSymbol.GetConstructed(
            typeof(IList[ValueTuple[DateTime]]),
            typeof(IList[_]),
            ImmutableArray.Create[TypeSymbol](legacyVt1Dt)
        )
        Assert.True(GSharpBinder.SatisfiesClrInterfaceConstraint(metaListVt1Dt, legacyIListVt1Dt, tp: nil))
        Assert.False(GSharpBinder.SatisfiesClrInterfaceConstraint(metaListVt1Guid, legacyIListVt1Dt, tp: nil))

        // 2. Non-canonical ValueTuple<int,...,DateTime> matches the equivalent legacy non-canonical construction,
        //    and does NOT match a canonical 8-element TupleTypeSymbol.
        let metaNonCanon = set.GetConstructed(
            vt8Def,
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                metaDateTime
            )
        )
        let legacyNonCanon = ImportedTypeSymbol.GetConstructed(
            typeof(ValueTuple[int32, int32, int32, int32, int32, int32, int32, DateTime]),
            typeof(ValueTuple[_, _, _, _, _, _, _, _]),
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                legacyDateTime
            )
        )
        let canonicalEightTuple = TupleTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                metaDateTime
            ),
            ImmutableArray.Create[string?](nil, nil, nil, nil, nil, nil, nil, nil)
        )
        Assert.True(GSharpBinder.SameConstraintType(metaNonCanon, legacyNonCanon))
        Assert.False(GSharpBinder.SameConstraintType(metaNonCanon, canonicalEightTuple))
    }

    @Fact
    func Round6_Finding2_OpenMapWithReferenceOnlyHandleBackedValue_ResolvesView_AndBindsValuesAndCount() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace MapRefOnly5144 {\n" +
                "    public sealed class MapEntry {\n" +
                "        public int Id;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "MapRefOnly5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod_ = set.FindModule("MapRefOnly5144Lib")!!
        let entryMeta = RequireType(mod_, "MapRefOnly5144.MapEntry")
        Assert.Null(entryMeta.ClrType)

        let mapSym = MapTypeSymbol.Get(TypeSymbol.String, entryMeta)
        Assert.Null(mapSym.ClrType)

        // Without resolver, reference-only value type cannot project; with resolver, open-map view succeeds.
        Assert.False(MemberLookup.TryGetSymbolicOpenMapReceiverView(mapSym, out _))
        Assert.True(MemberLookup.TryGetSymbolicOpenMapReceiverView(mapSym, resolver, out var mapView))
        Assert.Equal(2, mapView.TypeArguments.Length)
        Assert.Equal(TypeSymbol.String, mapView.TypeArguments[0])
        Assert.Same(entryMeta, mapView.TypeArguments[1])

        // End-to-end member access (.Count and .Values) binds cleanly in handles mode.
        let program = BindProgram(
            "package MapAccess5144\n" +
                "import MapRefOnly5144\n" +
                "public func ReadMap(entries map[string, MapEntry]) int32 {\n" +
                "    let vals = entries.Values\n" +
                "    return entries.Count + vals.Count\n" +
                "}\n",
            resolver
        )
        let errors = program.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error).ToArray()
        Assert.True(
            errors.Length == 0,
            "Unexpected diagnostics: ${string.Join("; ", errors.Select((d Diagnostic) -> d.ToString()))}"
        )
    }

    @Fact
    func Round6_Finding3_SourceCollectionReturningImportedEnumeratorWithoutMoveNext_IsRejected() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace SyncEnum5144 {\n" +
                "    public struct MissingMoveNextEnumerator {\n" +
                "        public string Current => \"x\";\n" +
                "    }\n" +
                "    public struct ValidSyncEnumerator {\n" +
                "        public bool MoveNext() => false;\n" +
                "        public string Current => \"x\";\n" +
                "    }\n" +
                "}\n",
            assemblyName: "SyncEnum5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod_ = set.FindModule("SyncEnum5144Lib")!!
        let badEnumMeta = RequireType(mod_, "SyncEnum5144.MissingMoveNextEnumerator")
        let goodEnumMeta = RequireType(mod_, "SyncEnum5144.ValidSyncEnumerator")
        Assert.Null(badEnumMeta.ClrType)
        Assert.Null(goodEnumMeta.ClrType)

        // Direct sync enumerator probe rejects missing MoveNext() while Current-only helper stays usable by async.
        Assert.False(MemberLookupHandleQueries.TryGetMetadataSyncEnumeratorElementType(badEnumMeta, out _))
        Assert.True(MemberLookupHandleQueries.TryGetMetadataEnumeratorElementType(badEnumMeta, out var rawCurrent))
        Assert.Equal(TypeSymbol.String, rawCurrent)
        Assert.True(MemberLookupHandleQueries.TryGetMetadataSyncEnumeratorElementType(goodEnumMeta, out var validElem))
        Assert.Equal(TypeSymbol.String, validElem)

        // Source collection probe through MemberLookup.TryGetUserPatternEnumerableElementType rejects bad enumerator.
        let program = BindProgram(
            "package SyncEnumProbe5144\n" +
                "import SyncEnum5144\n" +
                "public struct BadCollection {\n" +
                "    public func GetEnumerator() MissingMoveNextEnumerator -> MissingMoveNextEnumerator()\n" +
                "}\n" +
                "public struct GoodCollection {\n" +
                "    public func GetEnumerator() ValidSyncEnumerator -> ValidSyncEnumerator()\n" +
                "}\n",
            resolver
        )
        let badColl = program.Structs.Single((s StructSymbol) -> s.Name == "BadCollection")
        let goodColl = program.Structs.Single((s StructSymbol) -> s.Name == "GoodCollection")
        Assert.False(MemberLookup.TryGetUserPatternEnumerableElementType(badColl, out _))
        Assert.True(MemberLookup.TryGetUserPatternEnumerableElementType(goodColl, out var probedElem))
        Assert.Equal(TypeSymbol.String, probedElem)
    }

    @Fact
    func Round6_Finding4_AnnotatedSliceWithNullableStringElement_PreservesElementNullabilityInArrayShape() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!

        let iEnumDef = RequireWellKnown(set, "System.Collections.Generic.IEnumerable`1")
        let nullableStr = NullableTypeSymbol.Get(TypeSymbol.String)
        let metaIEnumStr = set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let metaIEnumNullStr = set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](nullableStr))

        // Wrap a plain SliceTypeSymbol(string) in NullabilityAnnotatedTypeSymbol with flags [1 (non-null array), 2 (nullable element)].
        let annotatedSlice = NullabilityAnnotatedTypeSymbol(
            SliceTypeSymbol.Get(TypeSymbol.String),
            ImmutableArray.Create[uint8](1, 2)
        )
        Assert.True(
            MemberLookupHandleQueries.TryGetImportedArrayShape(
                annotatedSlice,
                out var rank,
                out var isSz,
                out var elemSym
            )
        )
        Assert.Equal(1, rank)
        Assert.True(isSz)
        Assert.NotNull(elemSym)
        Assert.True(elemSym.IsStatedNullable)
        Assert.Equal(TypeSymbol.String, elemSym.UnwrapAnyNullability())

        // Covariant constraint check rejects annotated string?[] for IEnumerable[string], accepts for IEnumerable[string?].
        Assert.False(GSharpBinder.SatisfiesClrInterfaceConstraint(annotatedSlice, metaIEnumStr, tp: nil))
        Assert.True(GSharpBinder.SatisfiesClrInterfaceConstraint(annotatedSlice, metaIEnumNullStr, tp: nil))
    }

    @Fact
    func Round7_Finding1_KeyValuePairWithNullableIntAndHandleBackedTuple_PreservesNullableIntInBridge() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!

        let kvpDef = RequireWellKnown(set, "System.Collections.Generic.KeyValuePair`2")
        let dateTimeMeta = RequireWellKnown(set, "System.DateTime")
        let dtTuple = TupleTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](dateTimeMeta, dateTimeMeta),
            ImmutableArray.Create[string?](nil, nil)
        )
        let nullableInt = NullableTypeSymbol.Get(TypeSymbol.Int32)
        let kvpSym = set.GetConstructed(kvpDef, ImmutableArray.Create[TypeSymbol](nullableInt, dtTuple))
        Assert.Null(kvpSym.ClrType)

        Assert.True(
            MemberLookupHandleQueries.TryGetReflectionType(
                kvpSym,
                resolver,
                out var exactClr,
                allowSymbolicErasure: false
            )
        )
        Assert.Equal("System.Collections.Generic.KeyValuePair`2", exactClr.GetGenericTypeDefinition().FullName)
        let keyClr = exactClr.GetGenericArguments()[0]
        let valClr = exactClr.GetGenericArguments()[1]
        Assert.True(keyClr.IsGenericType)
        Assert.Equal("System.Nullable`1", keyClr.GetGenericTypeDefinition().FullName)
        Assert.Equal("System.Int32", keyClr.GetGenericArguments()[0].FullName)
        Assert.Equal("System.ValueTuple`2", valClr.GetGenericTypeDefinition().FullName)
        Assert.Equal("System.DateTime", valClr.GetGenericArguments()[0].FullName)
        Assert.Equal("System.DateTime", valClr.GetGenericArguments()[1].FullName)
    }

    @Fact
    func Round7_Finding2_DualGenericTupleInterfaceWithSourceClass_SelectsExactErasedInterface() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace DualGenericTuple5144 {\n" +
                "    public interface IBox<T> {\n" +
                "        T Value { get; }\n" +
                "    }\n" +
                "    public class Dual<T> : IBox<(T, int)>, IBox<(string, T)> {\n" +
                "        (T, int) IBox<(T, int)>.Value => default;\n" +
                "        (string, T) IBox<(string, T)>.Value => default;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "DualGenericTuple5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod_ = set.FindModule("DualGenericTuple5144Lib")!!
        let dualDef = RequireType(mod_, "DualGenericTuple5144.Dual`1")

        let program = BindProgram("package DualLocal5144\npublic class Local7 { public var Id int32 }\n", resolver)
        let localClass = program.Structs.Single((s StructSymbol) -> s.Name == "Local7")
        let importCtx = CompilationImportContext(set)
        let dualOfLocal = importCtx.GetConstructed(dualDef, ImmutableArray.Create[TypeSymbol](localClass))
        Assert.Null(dualOfLocal.ClrType)

        let iBoxOpen = ResolveRefl(resolver, "DualGenericTuple5144.IBox`1")
        let vt2Open = ResolveRefl(resolver, "System.ValueTuple`2")
        let reflObj = ResolveRefl(resolver, "System.Object")
        let reflInt = ResolveRefl(resolver, "System.Int32")
        let reflStr = ResolveRefl(resolver, "System.String")

        let iBoxStrObjProp = iBoxOpen.MakeGenericType(vt2Open.MakeGenericType(reflStr, reflObj)).GetProperty("Value")!!
        let iBoxObjIntProp = iBoxOpen.MakeGenericType(vt2Open.MakeGenericType(reflObj, reflInt)).GetProperty("Value")!!

        // Second interface IBox<(string, object)> must select IBox<(string, Local7)>, NOT fall back to IBox<(Local7, int)>.
        let strLocalResult = MemberLookup.GetClrPropertyTypeSymbol(dualOfLocal, iBoxStrObjProp)
        let strLocalTuple = Assert.IsType[TupleTypeSymbol](strLocalResult)
        Assert.Equal(TypeSymbol.String, strLocalTuple.ElementTypes[0])
        Assert.Same(localClass, strLocalTuple.ElementTypes[1])

        // First interface IBox<(object, int)> selects IBox<(Local7, int)>.
        let localIntResult = MemberLookup.GetClrPropertyTypeSymbol(dualOfLocal, iBoxObjIntProp)
        let localIntTuple = Assert.IsType[TupleTypeSymbol](localIntResult)
        Assert.Same(localClass, localIntTuple.ElementTypes[0])
        Assert.Equal(TypeSymbol.Int32, localIntTuple.ElementTypes[1])
    }

    @Fact
    func Round7_Finding3_DualCanonicalAndNonCanonicalEightTupleInterfaces_DisambiguateExactOwner() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace DualEightTuple5144 {\n" +
                "    public interface IBox<T> {\n" +
                "        T Value { get; }\n" +
                "    }\n" +
                "    public class DualEight :\n" +
                "        IBox<(int, int, int, int, int, int, int, DateTime)>,\n" +
                "        IBox<ValueTuple<int, int, int, int, int, int, int, DateTime>> {\n" +
                "        (int, int, int, int, int, int, int, DateTime) IBox<(int, int, int, int, int, int, int, DateTime)>.Value => default;\n" +
                "        ValueTuple<int, int, int, int, int, int, int, DateTime> IBox<ValueTuple<int, int, int, int, int, int, int, DateTime>>.Value => default;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "DualEightTuple5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod_ = set.FindModule("DualEightTuple5144Lib")!!
        let dualEightMeta = RequireType(mod_, "DualEightTuple5144.DualEight")
        let dateTimeMeta = RequireWellKnown(set, "System.DateTime")
        Assert.Null(dualEightMeta.ClrType)

        let iBoxOpen = ResolveRefl(resolver, "DualEightTuple5144.IBox`1")
        let vt1Open = ResolveRefl(resolver, "System.ValueTuple`1")
        let vt8Open = ResolveRefl(resolver, "System.ValueTuple`8")
        let reflInt = ResolveRefl(resolver, "System.Int32")
        let reflDateTime = ResolveRefl(resolver, "System.DateTime")

        let canonEightRefl = vt8Open.MakeGenericType(
            reflInt,
            reflInt,
            reflInt,
            reflInt,
            reflInt,
            reflInt,
            reflInt,
            vt1Open.MakeGenericType(reflDateTime)
        )
        let nonCanonEightRefl = vt8Open.MakeGenericType(
            reflInt,
            reflInt,
            reflInt,
            reflInt,
            reflInt,
            reflInt,
            reflInt,
            reflDateTime
        )

        let canonProp = iBoxOpen.MakeGenericType(canonEightRefl).GetProperty("Value")!!
        let nonCanonProp = iBoxOpen.MakeGenericType(nonCanonEightRefl).GetProperty("Value")!!

        // Non-canonical ValueTuple<..., DateTime> must NOT match canonical interface #1; must return ConstructedMetadataTypeSymbol.
        let nonCanonResult = MemberLookup.GetClrPropertyTypeSymbol(dualEightMeta, nonCanonProp)
        let nonCanonCon = Assert.IsType[ConstructedMetadataTypeSymbol](nonCanonResult)
        Assert.Equal("System.ValueTuple`8", nonCanonCon.Definition.FullName)
        Assert.True(DeclarationBinderHandleQueries.AreSameImportedType(dateTimeMeta, nonCanonCon.TypeArguments[7]))

        // Canonical 8-element tuple matches interface #1 and returns TupleTypeSymbol.
        let canonResult = MemberLookup.GetClrPropertyTypeSymbol(dualEightMeta, canonProp)
        let canonTuple = Assert.IsType[TupleTypeSymbol](canonResult)
        Assert.Equal(8, canonTuple.ElementTypes.Length)
        Assert.True(DeclarationBinderHandleQueries.AreSameImportedType(dateTimeMeta, canonTuple.ElementTypes[7]))
    }

    @Fact
    func Round8_Finding1_ReferenceOnlyHandleBackedAsyncStream_LowersAndEmitsCleanly() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "using System.Threading.Tasks;\n" +
                "namespace RefOnlyAsyncStream5144 {\n" +
                "    public sealed class CustomAsyncEnumerator : IAsyncDisposable {\n" +
                "        private int _i;\n" +
                "        public ValueTask<bool> MoveNextAsync() => new ValueTask<bool>(_i++ < 2);\n" +
                "        public string Current => \"item\";\n" +
                "        public ValueTask DisposeAsync() => default;\n" +
                "    }\n" +
                "    public sealed class CustomAsyncStream {\n" +
                "        public CustomAsyncEnumerator GetAsyncEnumerator() => new CustomAsyncEnumerator();\n" +
                "    }\n" +
                "}\n",
            assemblyName: "RefOnlyAsyncStream5144Lib"
        )
        {
            using let mode = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            let set = resolver.ImageSet!!
            let mod_ = set.FindModule("RefOnlyAsyncStream5144Lib")!!
            let streamMeta = RequireType(mod_, "RefOnlyAsyncStream5144.CustomAsyncStream")
            Assert.Null(streamMeta.ClrType)

            // Without resolver, reference-only stream fails protocol resolution; with resolver, it succeeds.
            Assert.False(MemberLookup.TryResolveClrAsyncEnumerableProtocol(streamMeta, out _))
            Assert.True(MemberLookup.TryResolveClrAsyncEnumerableProtocol(streamMeta, out var proto, resolver))
            Assert.Equal("GetAsyncEnumerator", proto.GetAsyncEnumerator.Name)
            Assert.Equal("MoveNextAsync", proto.MoveNextAsync.Name)
            Assert.Equal("Current", proto.CurrentMember.Name)
            Assert.NotNull(proto.DisposeAsync)
        }

        let source = "package RefOnlyAsyncEmit5144\n" +
            "import System.Threading.Tasks\n" +
            "import RefOnlyAsyncStream5144\n" +
            "public async func Consume(stream CustomAsyncStream) Task[int32] {\n" +
            "    var count = 0\n" +
            "    await for item in stream {\n" +
            "        count += item.Length\n" +
            "    }\n" +
            "    return count\n" +
            "}\n"

        var mlcBytes = Array.Empty[uint8]()
        var handlesBytes = Array.Empty[uint8]()
        {
            using let mode = MetadataModel.Override(MetadataModelMode.Mlc)
            using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            mlcBytes = EmitDeterministicBytes(source, resolver, assemblyName: "RefOnlyAsyncEmit5144")
        }
        {
            using let mode = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            handlesBytes = EmitDeterministicBytes(source, resolver, assemblyName: "RefOnlyAsyncEmit5144")
        }
        Assert.NotEmpty(handlesBytes)
        Assert.Equal(mlcBytes, handlesBytes)
    }

    @Fact
    func Round8_Finding2_SourceCollectionReturningHandleBackedEnumerator_LowersAndEmitsCleanly() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace RefOnlySyncEnum5144 {\n" +
                "    public struct CustomSyncEnumerator : IDisposable {\n" +
                "        private int _i;\n" +
                "        public bool MoveNext() => _i++ < 3;\n" +
                "        public int Current => _i;\n" +
                "        public void Dispose() { }\n" +
                "    }\n" +
                "}\n",
            assemblyName: "RefOnlySyncEnum5144Lib"
        )
        let source = "package RefOnlySyncEmit5144\n" +
            "import RefOnlySyncEnum5144\n" +
            "public struct SourceCollection {\n" +
            "    public func GetEnumerator() CustomSyncEnumerator -> CustomSyncEnumerator()\n" +
            "}\n" +
            "public func SumAll(coll SourceCollection) int32 {\n" +
            "    var total = 0\n" +
            "    for item in coll {\n" +
            "        total += item\n" +
            "    }\n" +
            "    return total\n" +
            "}\n"

        var mlcBytes = Array.Empty[uint8]()
        var handlesBytes = Array.Empty[uint8]()
        {
            using let mode = MetadataModel.Override(MetadataModelMode.Mlc)
            using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            mlcBytes = EmitDeterministicBytes(source, resolver, assemblyName: "RefOnlySyncEmit5144")
        }
        {
            using let mode = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            handlesBytes = EmitDeterministicBytes(source, resolver, assemblyName: "RefOnlySyncEmit5144")
        }
        Assert.NotEmpty(handlesBytes)
        Assert.Equal(mlcBytes, handlesBytes)
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private func BuildStructWithUnsupportedCtorFeatureImage(assemblyName string) []uint8 {
        let mb = MetadataBuilder()
        let _ = mb.AddModule(
            0,
            mb.GetOrAddString(assemblyName + ".dll"),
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
        let runtimeRef = mb.AddAssemblyReference(
            mb.GetOrAddString("System.Runtime"),
            Version(10, 0, 0, 0),
            default(StringHandle),
            mb.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
            default(AssemblyFlags),
            default(BlobHandle)
        )
        let valueTypeRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("ValueType"))
        let cfrRef = mb.AddTypeReference(
            runtimeRef,
            mb.GetOrAddString("System.Runtime.CompilerServices"),
            mb.GetOrAddString("CompilerFeatureRequiredAttribute")
        )
        let strCtorSig = BlobBuilder()
        BlobEncoder(strCtorSig)
            .MethodSignature(isInstanceMethod: true)
            .Parameters(1, (r ReturnTypeEncoder) -> r.Void(), (p ParametersEncoder) -> p.AddParameter().Type().String())
        let cfrCtorRef = mb.AddMemberReference(cfrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(strCtorSig))

        let emptyCtorSig = BlobBuilder()
        BlobEncoder(emptyCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
            0,
            (r ReturnTypeEncoder) -> r.Void(),
            (_ ParametersEncoder) -> { }
        )
        let emptyCtorSigHandle = mb.GetOrAddBlob(emptyCtorSig)

        let _ = mb.AddTypeDefinition(
            default(TypeAttributes),
            default(StringHandle),
            mb.GetOrAddString("<Module>"),
            default(EntityHandle),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let unsupportedCtor = mb.AddMethodDefinition(
            MethodAttributes.Public |
                MethodAttributes.HideBySig |
                MethodAttributes.SpecialName |
                MethodAttributes.RTSpecialName,
            MethodImplAttributes.IL,
            mb.GetOrAddString(".ctor"),
            emptyCtorSigHandle,
            -1,
            MetadataTokens.ParameterHandle(1)
        )
        let _ = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
            mb.GetOrAddString("CtorFeat5144"),
            mb.GetOrAddString("UnsupportedCtorStruct"),
            valueTypeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            unsupportedCtor
        )
        let _ = mb.AddTypeDefinition(
            TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
            mb.GetOrAddString("CtorFeat5144"),
            mb.GetOrAddString("PlainStruct"),
            valueTypeRef,
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(2)
        )
        let cfrBlob = BlobBuilder()
        cfrBlob.WriteUInt16(0x0001)
        cfrBlob.WriteSerializedString("UnsupportedFutureCtorFeature")
        cfrBlob.WriteUInt16(0)
        let _ = mb.AddCustomAttribute(unsupportedCtor, cfrCtorRef, mb.GetOrAddBlob(cfrBlob))

        let peBuilder = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(mb), BlobBuilder())
        let peBlob = BlobBuilder()
        let _ = peBuilder.Serialize(peBlob)
        return peBlob.ToArray()
    }

    private func EmitDeterministicBytes(source string, references ReferenceResolver, assemblyName string) []uint8 {
        let tree = SyntaxTree.Parse(SourceText.From(source, "Parity5144.gs"))
        using let compilation = Compilation(references, ownsReferences: false, tree){
            IsLibrary = true,
            AssemblyName = assemblyName,
            DebugInformation = DebugInformationOptions{Deterministic: true}
        }
        using let stream = MemoryStream()
        let result = compilation.Emit(
            peStream: stream,
            pdbStream: nil,
            refStream: nil,
            assemblyName: assemblyName,
            assemblyVersion: "1.0.0.0"
        )
        Assert.True(
            result.Success,
            string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}"))
        )
        return stream.ToArray()
    }

    private func ResolveRefl(resolver ReferenceResolver, fullName string) Type {
        let found = resolver.TryResolveType(fullName, requireExternalVisibility: false, out var resolved)
        Assert.True(found, "Failed to resolve reflection type $fullName")
        Assert.NotNull(resolved)
        return resolved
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

    private func BindProgram(
        source string,
        references ReferenceResolver,
        assemblyName string = "Test5144"
    ) BoundProgram {
        let tree = SyntaxTree.Parse(SourceText.From(source, "Test5144.gs"))
        let syntaxErrors = tree.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error).ToArray()
        Assert.True(
            syntaxErrors.Length == 0,
            "Failed to parse fixture: ${string.Join("; ", syntaxErrors.Select((d Diagnostic) -> d.ToString()))}"
        )
        let compilation = Compilation(references, tree){IsLibrary = true, AssemblyName = assemblyName}
        return compilation.GetBoundProgram(default(CancellationToken))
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
