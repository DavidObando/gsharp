// <copyright file="Issue5144BindingAuxHandleBackedTests.gs" company="GSharp">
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
import System.Security.Cryptography
import System.Text
import System.Text.RegularExpressions
import Xunit

/// ADR-0209 PR 6e-vi (#5144): source-level `.ClrType` regression guard across all 45 remaining
/// `Binding/` files plus `BindingAuxHandleQueries.gs`, handle-backed (`ClrType == nil`) behavioral
/// tests, unsigned framework spoof rejection, reference-only DLL tests, and `mlc`/`compare` PE parity.
open class Issue5144BindingAuxHandleBackedTests {
    // -------------------------------------------------------------------------
    // 1. Source-level regression guard: 0 `.ClrType` / `ClrType:` code reads
    // -------------------------------------------------------------------------

    @Fact
    func No_ClrType_References_In_All_45_Remaining_Binding_Files_And_Helper() {
        let relativePaths = []string{
            "BindingAuxHandleQueries.gs",
            "BoundScope.gs",
            "ExpressionBinder.NativeSlices.gs",
            "ExpressionBinder.Assignments.gs",
            "ByRefStorageMatching.gs",
            "PatternBinder.gs",
            "ExpressionBinder.Async.gs",
            "ExhaustivenessAnalyzer.gs",
            "BoundStructLiteralExpression.gs",
            "StructuralProjectionPlan.gs",
            "NullabilityInvarianceDiagnostics.gs",
            "NativeProtocolSafety.gs",
            "VariadicCarriers.gs",
            "ConstantExpressionEvaluator.gs",
            "ChannelRuntimeBinder.gs",
            "BoundBinaryOperator.gs",
            "RefStructAsyncLivenessAnalyzer.gs",
            "MagicCollectionZeroValue.gs",
            "BlittableDetector.gs",
            "NarrowingState.gs",
            "ManagedReferenceSafetyAnalyzer.gs",
            "ExternalClrOverrideResolver.gs",
            "ExpressionBinder.SwitchExpr.gs",
            "EnumOperatorTable.gs",
            "CompilerFeatureRequiredAnalyzer.gs",
            Path.Combine("Submissions", "ExpressionBinder.Submissions.gs"),
            "StructLayoutBinder.gs",
            "RendezvousBatchAnalyzer.gs",
            "PInvokeBinder.gs",
            "InterpolatedStringHandlerInfo.gs",
            "DiagnosticPayloads.gs",
            "CallerInfo.gs",
            "BoundClrConversionCallExpression.gs",
            "SynthesizedRefDelegateCache.gs",
            Path.Combine("Suspension", "SuspendingCallRewriter.gs"),
            "SmartCastStability.gs",
            "PrefixRetarget.gs",
            "ManagedReferenceOrigins.gs",
            Path.Combine("Incremental", "IncrementalForkPlanner.gs"),
            "ExpressionTreeRestrictionValidator.gs",
            "BoundUnaryOperator.gs",
            "BoundTreeRewriter.gs",
            "BoundNodePrinter.gs",
            "BoundIndexExpression.gs",
            "BoundConstantPattern.gs",
            "BoundAttribute.gs"
        }

        let bindingDir = Path.Combine(TestSource.Root, "src", "Core", "CodeAnalysis", "Binding")
        let offenders = List[string]()
        var scannedFiles = 0

        for rel in relativePaths {
            let fullPath = Path.Combine(bindingDir, rel)
            Assert.True(File.Exists(fullPath), "Expected source file not found: $fullPath")
            scannedFiles++
            ScanFileForClrType(fullPath, offenders)
        }

        Assert.Equal(46, scannedFiles)
        if offenders.Count > 0 {
            let sb = StringBuilder()
            sb.AppendLine("ADR-0209 PR 6e-vi regression: found ${offenders.Count} `ClrType` code reference(s):")
            for offender in offenders {
                sb.AppendLine("  $offender")
            }
            Assert.Fail(sb.ToString())
        }
    }

    // -------------------------------------------------------------------------
    // 2. Handle-backed enums, exhaustiveness, operators, constants, and patterns
    // -------------------------------------------------------------------------

    @Fact
    func HandleBacked_Enums_Exhaustiveness_Operators_And_Constants() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let dateTimeKind = RequireType(coreLib, "System.DateTimeKind")
        let dayOfWeek = RequireType(coreLib, "System.DayOfWeek")
        let int32Def = RequireType(coreLib, "System.Int32")
        let objectDef = RequireType(coreLib, "System.Object")
        let stringDef = RequireType(coreLib, "System.String")
        let guidDef = RequireType(coreLib, "System.Guid")
        let sbDef = RequireType(coreLib, "System.Text.StringBuilder")
        let idispDef = RequireType(coreLib, "System.IDisposable")

        Assert.Null(dateTimeKind.ClrType)
        Assert.Null(dayOfWeek.ClrType)
        Assert.Null(guidDef.ClrType)

        // EnumOperatorTable over handle-backed enums
        Assert.True(EnumOperatorTable.IsEnumType(dateTimeKind))
        Assert.False(EnumOperatorTable.IsEnumType(NullableTypeSymbol.Get(dateTimeKind)))
        Assert.False(EnumOperatorTable.IsEnumType(guidDef))
        Assert.Equal(TypeSymbol.Int32, EnumOperatorTable.GetUnderlyingType(dateTimeKind))
        Assert.False(EnumOperatorTable.IsUnsignedEnumUnderlying(dateTimeKind))

        // ExhaustivenessAnalyzer: enum discriminant and variants
        Assert.True(ExhaustivenessAnalyzer.IsExhaustiveDiscriminant(dateTimeKind))
        Assert.True(BindingAuxHandleQueries.TryGetImportedEnumVariants(dateTimeKind, out var variants))
        Assert.NotEmpty(variants)
        Assert.Contains(variants, (v(Name string, Value object)) -> v.Name == "Utc")
        Assert.Contains(variants, (v(Name string, Value object)) -> v.Name == "Local")
        Assert.Contains(variants, (v(Name string, Value object)) -> v.Name == "Unspecified")

        // BoundBinaryOperator & BoundUnaryOperator over handle-backed types
        Assert.True(BoundBinaryOperator.IsReferenceEqualityOperand(sbDef))
        Assert.True(BoundBinaryOperator.IsReferenceEqualityOperand(idispDef))
        Assert.False(BoundBinaryOperator.IsReferenceEqualityOperand(guidDef))
        Assert.False(BoundBinaryOperator.IsReferenceEqualityOperand(dateTimeKind))

        let liftedEnumUnary = BoundUnaryOperator.Bind(SyntaxKind.TildeToken, NullableTypeSymbol.Get(dateTimeKind))
        Assert.NotNull(liftedEnumUnary)
        let liftedEnumOr = BoundBinaryOperator.Bind(
            SyntaxKind.PipeToken,
            NullableTypeSymbol.Get(dateTimeKind),
            NullableTypeSymbol.Get(dateTimeKind)
        )
        Assert.NotNull(liftedEnumOr)
        let liftedIntAdd = BoundBinaryOperator.Bind(
            SyntaxKind.PlusToken,
            NullableTypeSymbol.Get(TypeSymbol.Int32),
            NullableTypeSymbol.Get(TypeSymbol.Int32)
        )
        Assert.NotNull(liftedIntAdd)

        // BoundConstantPattern classification for handle-backed System.Object and object?
        Assert.Equal(
            ConstantPatternTestKind.ObjectEquals,
            BoundConstantPattern.ClassifyTestOf(objectDef, valueIsNullLiteral: false, TypeSymbol.Int32)
        )
        Assert.Equal(
            ConstantPatternTestKind.ObjectEquals,
            BoundConstantPattern.ClassifyTestOf(
                NullableTypeSymbol.Get(objectDef),
                valueIsNullLiteral: false,
                TypeSymbol.Int32
            )
        )
        Assert.Equal(
            ConstantPatternTestKind.BoxedFloatEquals,
            BoundConstantPattern.ClassifyTestOf(objectDef, valueIsNullLiteral: false, TypeSymbol.Float64)
        )

        // ConstantExpressionEvaluator host runtime type mapping
        Assert.True(BindingAuxHandleQueries.TryGetHostRuntimeTypeForConstant(int32Def, out var rtInt))
        Assert.True(ClrTypeUtilities.AreSame(rtInt, typeof(int32)))
        Assert.True(BindingAuxHandleQueries.TryGetHostRuntimeTypeForConstant(stringDef, out var rtStr))
        Assert.True(ClrTypeUtilities.AreSame(rtStr, typeof(string)))

        // PatternBinder predicates
        Assert.True(BindingAuxHandleQueries.IsImportedReferenceType(sbDef))
        Assert.False(BindingAuxHandleQueries.IsImportedReferenceType(guidDef))
        Assert.False(BindingAuxHandleQueries.IsImportedReferenceType(NullableTypeSymbol.Get(sbDef)))
        Assert.True(BindingAuxHandleQueries.SupportsImportedPropertyPattern(sbDef))
        Assert.True(BindingAuxHandleQueries.SupportsImportedPropertyPattern(guidDef))
        Assert.False(BindingAuxHandleQueries.SupportsImportedPropertyPattern(int32Def))
        Assert.False(BindingAuxHandleQueries.SupportsImportedPropertyPattern(dateTimeKind))
    }

    // -------------------------------------------------------------------------
    // 3. Handle-backed ByRefStorageMatching, Narrowing, Variance, SwitchExpr,
    //    PInvoke, Blittable, CallerInfo, VariadicCarriers, DocID, and Channels
    // -------------------------------------------------------------------------

    @Fact
    func HandleBacked_Auxiliary_Binding_Queries_And_Generic_Constructions() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let ctx = CompilationImportContext(set)

        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
        let action1Def = RequireType(coreLib, "System.Action`1")
        let func2Def = RequireType(coreLib, "System.Func`2")
        let roSpanDef = RequireType(coreLib, "System.ReadOnlySpan`1")
        let memDef = RequireType(coreLib, "System.Memory`1")
        let taskDef = RequireType(coreLib, "System.Threading.Tasks.Task")
        let task1Def = RequireType(coreLib, "System.Threading.Tasks.Task`1")
        let valueTaskDef = RequireType(coreLib, "System.Threading.Tasks.ValueTask")
        let valueTask1Def = RequireType(coreLib, "System.Threading.Tasks.ValueTask`1")
        let exceptionDef = RequireType(coreLib, "System.Exception")
        let safeHandleDef = RequireType(coreLib, "System.Runtime.InteropServices.SafeHandle")
        let guidDef = RequireType(coreLib, "System.Guid")
        let intDef = RequireType(coreLib, "System.Int32")
        let charDef = RequireType(coreLib, "System.Char")
        let objectDef = RequireType(coreLib, "System.Object")
        let valueTypeDef = RequireType(coreLib, "System.ValueType")
        let enumBaseDef = RequireType(coreLib, "System.Enum")
        let delegateBaseDef = RequireType(coreLib, "System.Delegate")
        let sbDef = RequireType(coreLib, "System.Text.StringBuilder")
        let idispDef = RequireType(coreLib, "System.IDisposable")

        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var listInt,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out var listStr,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                ienumDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out var ienumStr,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                action1Def,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var actionInt,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                func2Def,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String),
                out var funcIntStr,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                roSpanDef,
                ImmutableArray.Create[TypeSymbol](charDef),
                out var roCharSpan,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                roSpanDef,
                ImmutableArray.Create[TypeSymbol](intDef),
                out var roIntSpan,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                memDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out var memStr,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                task1Def,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var taskInt,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                valueTask1Def,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out var valueTaskStr,
                ctx
            )
        )

        Assert.Null(listInt.ClrType)
        Assert.Null(actionInt.ClrType)
        Assert.Null(roCharSpan.ClrType)
        Assert.Null(memStr.ClrType)

        // ByRefStorageMatching: arrays, constructed generics, natural delegates
        let metaSzInt = MetadataArrayTypeSymbol(TypeSymbol.Int32, isVector: true, set)
        Assert.True(
            ByRefStorageMatching.AreSameStorageType(
                SliceTypeSymbol.Get(TypeSymbol.Int32),
                metaSzInt,
                out _,
                out _,
                out _
            )
        )
        Assert.True(ByRefStorageMatching.AreSameStorageType(listInt, listInt, out _, out _, out _))
        Assert.False(ByRefStorageMatching.AreSameStorageType(listInt, listStr, out _, out _, out _))

        let fnActionInt = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32), TypeSymbol.Void)
        let fnIntToStr = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32), TypeSymbol.String)
        Assert.True(ByRefStorageMatching.AreSameStorageType(fnActionInt, actionInt, out _, out _, out _))
        Assert.True(ByRefStorageMatching.AreSameStorageType(fnIntToStr, funcIntStr, out _, out _, out _))
        Assert.False(ByRefStorageMatching.AreSameStorageType(fnActionInt, funcIntStr, out _, out _, out _))

        // CallerInfo: ReadOnlySpan<char>
        Assert.True(BindingAuxHandleQueries.IsReadOnlyCharSpan(roCharSpan))
        Assert.False(BindingAuxHandleQueries.IsReadOnlyCharSpan(roIntSpan))

        // NativeSlices: Memory<T> element extraction
        Assert.True(BindingAuxHandleQueries.TryGetCoreMemoryElementType(memStr, out var memElem))
        Assert.Equal(TypeSymbol.String, memElem)
        Assert.False(BindingAuxHandleQueries.TryGetCoreMemoryElementType(listStr, out _))

        // PInvokeBinder: SafeHandle & generic detection
        Assert.True(PInvokeBinder.IsSafeHandleType(safeHandleDef))
        Assert.True(PInvokeBinder.IsSafeHandleType(NullableTypeSymbol.Get(safeHandleDef)))
        Assert.False(PInvokeBinder.IsSafeHandleType(sbDef))
        Assert.True(BindingAuxHandleQueries.IsGenericType(listDef))
        Assert.True(BindingAuxHandleQueries.IsGenericType(listInt))
        Assert.False(BindingAuxHandleQueries.IsGenericType(guidDef))

        // BlittableDetector: handle-backed value struct
        Assert.True(BlittableDetector.IsValueStruct(guidDef))
        Assert.False(BlittableDetector.IsValueStruct(sbDef))
        Assert.True(BlittableDetector.IsBlittableValueStructPointee(guidDef))
        Assert.False(BlittableDetector.IsBlittableValueStructPointee(sbDef))

        // VariadicCarriers: element type & open definition full name
        Assert.Equal(TypeSymbol.Int32, VariadicCarriers.GetElementType(listInt))
        Assert.Equal(TypeSymbol.String, VariadicCarriers.GetElementType(ienumStr))
        Assert.Equal(VariadicCarriers.CarrierKind.List, VariadicCarriers.GetCarrierKind(listInt))
        Assert.Equal(VariadicCarriers.CarrierKind.Interface, VariadicCarriers.GetCarrierKind(ienumStr))
        Assert.Equal(VariadicCarriers.CarrierKind.Span, VariadicCarriers.GetCarrierKind(roCharSpan))

        // StructuralProjectionPlan: distinct generic constructions & projection object eligibility
        Assert.True(BindingAuxHandleQueries.IsDistinctConstructionOfSameImportedGeneric(listInt, listStr))
        Assert.False(BindingAuxHandleQueries.IsDistinctConstructionOfSameImportedGeneric(listInt, listInt))
        Assert.True(BindingAuxHandleQueries.IsProjectionImportedObjectType(sbDef))
        Assert.False(BindingAuxHandleQueries.IsProjectionImportedObjectType(objectDef))
        Assert.False(BindingAuxHandleQueries.IsProjectionImportedObjectType(roCharSpan))
        Assert.False(BindingAuxHandleQueries.IsProjectionImportedObjectType(actionInt))

        // DiagnosticPayloads: XML DocID for handle-backed types
        Assert.Equal("T:System.Collections.Generic.List`1", DiagnosticPayloads.GetTypeId(listInt))
        Assert.Equal("T:System.Text.StringBuilder", DiagnosticPayloads.GetTypeId(sbDef))

        // ChannelRuntimeBinder: Task/ValueTask shapes
        Assert.True(
            BindingAuxHandleQueries.TryGetGoOperandTaskShape(valueTaskDef, out var vtIsVt, out var vtIsGen, out _)
        )
        Assert.True(vtIsVt)
        Assert.False(vtIsGen)
        Assert.True(
            BindingAuxHandleQueries.TryGetGoOperandTaskShape(
                valueTaskStr,
                out var vt1IsVt,
                out var vt1IsGen,
                out var vt1Elem
            )
        )
        Assert.True(vt1IsVt)
        Assert.True(vt1IsGen)
        Assert.Equal(TypeSymbol.String, vt1Elem)
        Assert.Equal("valuetask", BindingAuxHandleQueries.GetTaskBodyShape(valueTaskStr))
        Assert.Equal("task", BindingAuxHandleQueries.GetTaskBodyShape(taskInt))
        Assert.Equal("value", BindingAuxHandleQueries.GetTaskBodyShape(taskDef))

        // SwitchExpr / Narrowing / RefStructAsyncLiveness / IncrementalForkPlanner
        Assert.True(BindingAuxHandleQueries.IsImportedNonEnumReferenceClass(sbDef))
        Assert.False(BindingAuxHandleQueries.IsImportedNonEnumReferenceClass(guidDef))
        Assert.False(BindingAuxHandleQueries.IsImportedNonEnumReferenceClass(idispDef))
        Assert.True(BindingAuxHandleQueries.IsExcludedImportedCommonBase(objectDef))
        Assert.True(BindingAuxHandleQueries.IsExcludedImportedCommonBase(valueTypeDef))
        Assert.True(BindingAuxHandleQueries.IsExcludedImportedCommonBase(enumBaseDef))
        Assert.True(BindingAuxHandleQueries.IsExcludedImportedCommonBase(delegateBaseDef))
        Assert.False(BindingAuxHandleQueries.IsExcludedImportedCommonBase(sbDef))

        Assert.True(BindingAuxHandleQueries.IsBoxingBase(objectDef))
        Assert.True(BindingAuxHandleQueries.IsBoxingBase(valueTypeDef))
        Assert.True(BindingAuxHandleQueries.IsBoxingBase(enumBaseDef))
        Assert.True(BindingAuxHandleQueries.IsBoxingBase(idispDef))
        Assert.False(BindingAuxHandleQueries.IsBoxingBase(sbDef))
        Assert.True(BindingAuxHandleQueries.TryCheckImportedBoxedSupertype(guidDef, objectDef, out var guidBoxes))
        Assert.True(guidBoxes)
        Assert.True(BindingAuxHandleQueries.TryCheckImportedBoxedSupertype(guidDef, sbDef, out var guidNotSb))
        Assert.False(guidNotSb)

        Assert.True(BindingAuxHandleQueries.IsSystemExceptionType(exceptionDef))
        Assert.False(BindingAuxHandleQueries.IsSystemExceptionType(sbDef))

        Assert.True(BindingAuxHandleQueries.ImportedInterfaceDeclaresMember(idispDef, "Dispose"))
        Assert.False(BindingAuxHandleQueries.ImportedInterfaceDeclaresMember(idispDef, "NonExistentMember5144"))
    }

    // -------------------------------------------------------------------------
    // 4. Reference-only third-party DLL types AND unsigned framework spoof rejection
    // -------------------------------------------------------------------------

    @Fact
    func ReferenceOnly_ThirdParty_Dll_And_Unsigned_Framework_Spoof_Rejection() {
        let spoofImg = BuildUnsignedFrameworkSpoofImage("SpoofBcl5144")
        let thirdPartyImg = BuildThirdPartyTypesImage("ThirdPartyAux5144")
        let set = BuildImageSetWithCustomImages(spoofImg, thirdPartyImg)

        let spoofMod = set.FindModule("SpoofBcl5144")!!
        let fakeException = RequireType(spoofMod, "System.Exception")
        let fakeSafeHandle = RequireType(spoofMod, "System.Runtime.InteropServices.SafeHandle")
        let fakeValueTask = RequireType(spoofMod, "System.Threading.Tasks.ValueTask")
        let fakeRoSpan = RequireType(spoofMod, "System.ReadOnlySpan`1")
        let fakeMemory = RequireType(spoofMod, "System.Memory`1")
        let fakeAction1 = RequireType(spoofMod, "System.Action`1")
        let fakeObject = RequireType(spoofMod, "System.Object")

        Assert.Null(fakeException.ClrType)
        Assert.Null(fakeSafeHandle.ClrType)
        Assert.Null(fakeValueTask.ClrType)

        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                fakeRoSpan,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Char),
                out var fakeRoCharSpan
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                fakeMemory,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var fakeMemInt
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                fakeAction1,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var fakeActionInt
            )
        )

        // All unsigned framework-name spoofs must be REJECTED!
        Assert.False(BindingAuxHandleQueries.IsSystemExceptionType(fakeException))
        Assert.False(BindingAuxHandleQueries.IsSafeHandleType(fakeSafeHandle))
        Assert.False(BindingAuxHandleQueries.TryGetGoOperandTaskShape(fakeValueTask, out _, out _, out _))
        Assert.False(BindingAuxHandleQueries.IsReadOnlyCharSpan(fakeRoCharSpan))
        Assert.False(BindingAuxHandleQueries.TryGetCoreMemoryElementType(fakeMemInt, out _))
        Assert.False(BindingAuxHandleQueries.IsObjectTypeUnwrappingNullable(fakeObject))
        Assert.False(BindingAuxHandleQueries.IsExcludedImportedCommonBase(fakeObject))

        let fnActionInt = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32), TypeSymbol.Void)
        Assert.False(ByRefStorageMatching.AreSameStorageType(fnActionInt, fakeActionInt, out _, out _, out _))

        // Reference-only third-party DLL enum (unsigned byte underlying) & interface member check & DocID
        let tpMod = set.FindModule("ThirdPartyAux5144")!!
        let byteEnum = RequireType(tpMod, "N5144.ThirdPartyByteEnum")
        let customIface = RequireType(tpMod, "N5144.IThirdPartyContract")
        let customStruct = RequireType(tpMod, "N5144.ThirdPartyBlittable")
        Assert.Null(byteEnum.ClrType)
        Assert.Null(customIface.ClrType)
        Assert.Null(customStruct.ClrType)

        Assert.True(EnumOperatorTable.IsEnumType(byteEnum))
        Assert.True(EnumOperatorTable.IsUnsignedEnumUnderlying(byteEnum))
        Assert.Equal(TypeSymbol.UInt8, EnumOperatorTable.GetUnderlyingType(byteEnum))
        Assert.True(BindingAuxHandleQueries.TryGetImportedEnumVariants(byteEnum, out var tpVariants))
        Assert.Equal(2, tpVariants.Length)
        Assert.Equal("Alpha", tpVariants[0].Name)
        Assert.Equal("Beta", tpVariants[1].Name)

        Assert.True(BindingAuxHandleQueries.ImportedInterfaceDeclaresMember(customIface, "Execute"))
        Assert.False(BindingAuxHandleQueries.ImportedInterfaceDeclaresMember(customIface, "Missing"))
        Assert.Equal("T:N5144.ThirdPartyBlittable", DiagnosticPayloads.GetTypeId(customStruct))
        Assert.True(BlittableDetector.IsValueStruct(customStruct))
        Assert.True(BlittableDetector.IsBlittableValueStructPointee(customStruct))
    }

    // -------------------------------------------------------------------------
    // 5. End-to-end mlc vs compare byte-identical PE parity + ADR-0154 witness
    // -------------------------------------------------------------------------

    @Fact
    func BindingAux_Mlc_Vs_Compare_Produces_ByteIdentical_PE_With_Discrimination_Witness() {
        let source = `
            package BindingAuxParity5144

            import System
            import System.Collections.Generic
            import System.Runtime.CompilerServices
            import System.Runtime.InteropServices
            import System.Text
            import System.Threading.Tasks

            struct Pair {
                var X int32
                var Y int32
            }

            class Holder {
                var Text StringBuilder
                init() {
                    this.Text = StringBuilder()
                }
            }

            func DescribeKind(k DateTimeKind) string {
                return switch k {
                    case DateTimeKind.Unspecified: "u"
                    case DateTimeKind.Utc: "z"
                    case DateTimeKind.Local: "l"
                }
            }

            func ConstantAndOperatorWork(a int32?, b int32?, o object) int32 {
                const c = cast[int32](3.5)
                var sum = c
                let lifted = a + b
                if lifted != nil {
                    sum += lifted
                }
                if o is "hello" {
                    sum += 10
                }
                if o is 42 {
                    sum += 20
                }
                return sum
            }

            func SwitchAndPatternWork(sb StringBuilder?, arr []int32, idx int32) int32 {
                var result = 0
                if sb != nil && sb is { Length: > 0 } {
                    result += sb.Length
                }
                if arr is [var first, ..] {
                    result += first
                }
                let chosen object = switch idx {
                    case 0: StringBuilder()
                    case 1: ArgumentException("bad")
                    default: InvalidOperationException("op")
                }
                if chosen != nil {
                    result += 1
                }
                return result
            }

            func AssignmentAndCallerInfo(h Holder, @CallerLineNumber line int32 = 0) int32 {
                h.Text.Capacity = 64
                return h.Text.Capacity + line
            }

            func VariadicCarrierWork(xs ...List[int32]) int32 {
                return xs.Count
            }

            func CallVariadic() int32 {
                return VariadicCarrierWork(1, 2, 3)
            }

            func SpanAndByRefWork(buf []int32) int32 {
                let s = span[int32](buf)
                var acc = s.Length
                if acc > 0 {
                    acc += s[0]
                }
                return acc
            }

            async func AsyncWork(flag bool) Task[int32] {
                if flag {
                    await Task.Yield()
                    return 7
                }
                return 3
            }

            @DllImport("native_aux_5144")
            func NativeTakeHandle(h SafeHandle?, ref pair Pair) int32;
            `

        let witnessSource = source.Replace("return 7", "return 99")

        let (mlcBytes, _) = EmitWithMetadataMode(source, MetadataModelMode.Mlc)
        let (compareBytes, disagreements) = EmitWithMetadataMode(source, MetadataModelMode.Compare)
        let (witnessBytes, _) = EmitWithMetadataMode(witnessSource, MetadataModelMode.Mlc)

        Assert.Equal(0, disagreements)
        Assert.NotEmpty(mlcBytes)
        Assert.Equal(SHA256.HashData(mlcBytes), SHA256.HashData(compareBytes))
        Assert.Equal(mlcBytes, compareBytes)
        // ADR-0154 discrimination witness: distinct source emits distinct PE bytes.
        Assert.NotEqual(SHA256.HashData(mlcBytes), SHA256.HashData(witnessBytes))
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    shared {
        private let DotClrTypePattern Regex = Regex("\\.ClrType\\b", RegexOptions.Compiled)
        private let PatternClrTypePattern Regex = Regex("\\bClrType\\s*:", RegexOptions.Compiled)

        private func HandleResolver() ReferenceResolver {
            using let _ = MetadataModel.Override(MetadataModelMode.Handles)
            let resolver = ReferenceResolver.Default()
            Assert.NotNull(resolver.ImageSet)
            return resolver
        }

        private func RequireType(module MetadataModule, fullName string) MetadataTypeSymbol {
            Assert.True(
                module.TryGetDefinition(fullName, out var handle),
                "Missing type $fullName in ${module.Identity.Name}"
            )
            return module.GetTypeSymbol(handle)
        }

        private func BuildImageSetWithCustomImages(customImages ...[]uint8) ReferenceImageSet {
            using let resolver = HandleResolver()
            let hostSet = resolver.ImageSet!!
            let builder = ImmutableArray.CreateBuilder[ReferenceImage](customImages.Length + hostSet.Modules.Length)
            for bytes in customImages {
                builder.Add(ReferenceImage(bytes, nil, true))
            }
            for mod in hostSet.Modules {
                builder.Add(ReferenceImage(mod.Image, mod.Path, mod.IsSearched))
            }
            return ReferenceImageSet(builder.MoveToImmutable())
        }

        private func EmitWithMetadataMode(source string, mode MetadataModelMode)([]uint8, int64) {
            using let modeOverride = MetadataModel.Override(mode)
            using let measurements = CompilationMeasurements.Start("test")
            using let resolver = SampleReferences.CreateResolver()
            let tree = SyntaxTree.Parse(SourceText.From(source, "binding_aux_parity.gs"))
            using let compilation = Compilation(resolver, ownsReferences: false, tree){
                DebugInformation = DebugInformationOptions{Deterministic: true}
            }
            using let stream = MemoryStream()
            let result = compilation.Emit(
                peStream: stream,
                pdbStream: nil,
                refStream: nil,
                assemblyName: "BindingAuxParity5144",
                assemblyVersion: "1.0.0.0"
            )
            Assert.True(
                result.Success,
                string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}"))
            )
            let disagreements = measurements.GetCounter(MetadataModelComparison.CounterName)
            return (stream.ToArray(), disagreements)
        }

        private func SerializePe(mb MetadataBuilder)[]uint8 {
            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(mb),
                BlobBuilder()
            )
            let peBlob = BlobBuilder()
            let _ = peBuilder.Serialize(peBlob)
            return peBlob.ToArray()
        }

        private func InitBuilder(assemblyName string)(MetadataBuilder, AssemblyReferenceHandle, TypeReferenceHandle) {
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
                mb.GetOrAddBlob([]uint8{0xb0, 0x3f, 0x5f, 0x7f, 0x11, 0xd5, 0x0a, 0x3a}),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let objRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Object"))
            let _ = mb.AddTypeDefinition(
                default(TypeAttributes),
                default(StringHandle),
                mb.GetOrAddString("<Module>"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            return (mb, runtimeRef, objRef)
        }

        private func BuildUnsignedFrameworkSpoofImage(assemblyName string)[]uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let valueTypeRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("ValueType")
            )
            let multicastDelegateRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("MulticastDelegate")
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("Object"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("Exception"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("System.Runtime.InteropServices"),
                mb.GetOrAddString("SafeHandle"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                mb.GetOrAddString("System.Threading.Tasks"),
                mb.GetOrAddString("ValueTask"),
                valueTypeRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let roSpanHandle = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("ReadOnlySpan`1"),
                valueTypeRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = mb.AddGenericParameter(roSpanHandle, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let memHandle = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("Memory`1"),
                valueTypeRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = mb.AddGenericParameter(memHandle, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let actionHandle = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Sealed,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("Action`1"),
                multicastDelegateRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = mb.AddGenericParameter(actionHandle, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            return SerializePe(mb)
        }

        private func BuildThirdPartyTypesImage(assemblyName string)[]uint8 {
            let (mb, runtimeRef, _) = InitBuilder(assemblyName)
            let valueTypeRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("ValueType")
            )
            let enumRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Enum"))

            // 1. N5144.ThirdPartyByteEnum : uint8 { Alpha = 1, Beta = 2 }
            let byteFieldSig = BlobBuilder()
            BlobEncoder(byteFieldSig).FieldSignature().Byte()
            let byteSigHandle = mb.GetOrAddBlob(byteFieldSig)

            let fValue = mb.AddFieldDefinition(
                FieldAttributes.Public | FieldAttributes.SpecialName | FieldAttributes.RTSpecialName,
                mb.GetOrAddString("value__"),
                byteSigHandle
            )
            let fAlpha = mb.AddFieldDefinition(
                FieldAttributes.Public | FieldAttributes.Static | FieldAttributes.Literal | FieldAttributes.HasDefault,
                mb.GetOrAddString("Alpha"),
                byteSigHandle
            )
            let _ = mb.AddConstant(fAlpha, uint8(1))
            let fBeta = mb.AddFieldDefinition(
                FieldAttributes.Public | FieldAttributes.Static | FieldAttributes.Literal | FieldAttributes.HasDefault,
                mb.GetOrAddString("Beta"),
                byteSigHandle
            )
            let _ = mb.AddConstant(fBeta, uint8(2))

            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("ThirdPartyByteEnum"),
                enumRef,
                fValue,
                MetadataTokens.MethodDefinitionHandle(1)
            )

            // 2. N5144.IThirdPartyContract { func Execute() }
            let voidSig = BlobBuilder()
            BlobEncoder(voidSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let mExecute = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual | MethodAttributes.HideBySig | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Execute"),
                mb.GetOrAddBlob(voidSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IThirdPartyContract"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(4),
                mExecute
            )

            // 3. N5144.ThirdPartyBlittable struct { public int32 Value; }
            let intFieldSig = BlobBuilder()
            BlobEncoder(intFieldSig).FieldSignature().Int32()
            let fBlit = mb.AddFieldDefinition(
                FieldAttributes.Public,
                mb.GetOrAddString("Value"),
                mb.GetOrAddBlob(intFieldSig)
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("ThirdPartyBlittable"),
                valueTypeRef,
                fBlit,
                MetadataTokens.MethodDefinitionHandle(2)
            )

            return SerializePe(mb)
        }

        private func ScanFileForClrType(file string, offenders List[string]) {
            let relative = TestSource.RelativeStem(file)
            let lines = File.ReadAllLines(file)
            var inBlockComment = false
            for var i = 0; i < lines.Length; i++ {
                let code = StripCommentsAndStrings(lines[i], ref inBlockComment)
                if DotClrTypePattern.IsMatch(code) || PatternClrTypePattern.IsMatch(code) {
                    offenders.Add("$relative:${i + 1}: ${lines[i].Trim()}")
                }
            }
        }

        private func StripCommentsAndStrings(line string, ref inBlockComment bool) string {
            let sb = StringBuilder(line.Length)
            var i = 0
            while i < line.Length {
                if inBlockComment {
                    if i + 1 < line.Length && line[i] == '*' && line[i + 1] == '/' {
                        inBlockComment = false
                        i += 2
                    } else {
                        i++
                    }
                    continue
                }
                if i + 1 < line.Length && line[i] == '/' && line[i + 1] == '/' {
                    break
                }
                if i + 1 < line.Length && line[i] == '/' && line[i + 1] == '*' {
                    inBlockComment = true
                    i += 2
                    continue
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
                    sb.Append(' ')
                    continue
                }
                sb.Append(line[i])
                i++
            }
            return sb.ToString()
        }
    }
}
