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
import System.Reflection.PortableExecutable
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

        // 2c. [Nullable(2)] on open T: ref -> T?, value -> unchanged, unconstrained in-scope U -> unchanged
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
        Assert.Equal(unconstrainedU, resolvedUMaybe)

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
        let enumArgs = MemberLookup.EnumerateConstructedTypeArgumentsThroughHierarchy(multiBoxDef, iBoxOpenRefl)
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

        {
            using let mlcMode = MetadataModel.Override(MetadataModelMode.Mlc)
            using let mlcResolver = ReferenceResolver.WithReferences([]string{libFixture.AssemblyPath})
            let mlcProgram = BindProgram(source, mlcResolver, assemblyName: "ParityConsumer5144")
            Assert.Empty(mlcProgram.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            using let ms = MemoryStream()
            ReflectionMetadataEmitter.Emit(mlcProgram, ms, references: mlcResolver, assemblyName: "ParityConsumer5144")
            mlcBytes = ms.ToArray()
        }
        {
            using let handlesMode = MetadataModel.Override(MetadataModelMode.Handles)
            using let handlesResolver = ReferenceResolver.WithReferences([]string{libFixture.AssemblyPath})
            Assert.NotNull(handlesResolver.ImageSet)
            let handlesProgram = BindProgram(source, handlesResolver, assemblyName: "ParityConsumer5144")
            Assert.Empty(handlesProgram.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error))
            using let ms = MemoryStream()
            ReflectionMetadataEmitter.Emit(
                handlesProgram,
                ms,
                references: handlesResolver,
                assemblyName: "ParityConsumer5144"
            )
            handlesBytes = ms.ToArray()
        }

        Assert.NotEmpty(mlcBytes)
        Assert.Equal(mlcBytes.Length, handlesBytes.Length)
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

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
