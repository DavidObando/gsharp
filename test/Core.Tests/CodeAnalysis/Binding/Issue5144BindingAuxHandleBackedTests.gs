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
    // 6. Round-1 Copilot review regression tests (Findings 1–8)
    // -------------------------------------------------------------------------

    @Fact
    func Round1_Finding1_And_Finding5_ExternalClrOverrideResolver_AbstractSlots_And_SymbolicGenericBase() {
        using let fixture = CSharpFixture(`
            namespace RefOnlyOverride5144 {
                public abstract class RemoteAbstractBase {
                    public abstract int Compute();
                }

                public abstract class GenericBase<T> {
                    public abstract T Echo(T value);
                }

                public abstract class GenericRoot<T> {
                    public abstract T Produce();
                }

                public abstract class GenericMid<U> : GenericRoot<System.Collections.Generic.List<U>> {
                }
            }
        `)
        using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let extMod = set.Modules.Single(
            (m MetadataModule) -> m.Identity.Name == Path.GetFileNameWithoutExtension(fixture.AssemblyPath)
        )
        let ctx = CompilationImportContext(set)

        // Finding 1: reference-only DLL handle-backed abstract base must report unimplemented slots even with references: nil.
        let remoteBase = RequireType(extMod, "RefOnlyOverride5144.RemoteAbstractBase")
        Assert.Null(remoteBase.ClrType)
        let concreteChild = MakeSourceClass("ConcreteChild5144", importedBase: remoteBase)
        let missing = ExternalClrOverrideResolver.GetUnimplementedAbstractMembers(concreteChild)
        Assert.Single(missing)
        Assert.Equal("RemoteAbstractBase", missing[0].DeclaringTypeName)
        Assert.Equal("Compute", missing[0].MemberName)
        Assert.True(ExternalClrOverrideResolver.HasUnimplementedAbstractMembers(concreteChild))

        // Finding 5: constructed metadata base with source-defined type arg must preserve open definition + symbolic substitution.
        let payload = MakeSourceClass("Payload5144")
        let genericBaseDef = RequireType(extMod, "RefOnlyOverride5144.GenericBase`1")
        let genericMidDef = RequireType(extMod, "RefOnlyOverride5144.GenericMid`1")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                genericBaseDef,
                ImmutableArray.Create[TypeSymbol](payload),
                out var genericBasePayload,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                genericBaseDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var genericBaseInt,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                genericMidDef,
                ImmutableArray.Create[TypeSymbol](payload),
                out var genericMidPayload,
                ctx
            )
        )
        Assert.Null(genericBasePayload.ClrType)
        Assert.True(BindingAuxHandleQueries.HasSubstitutableOrFixedArrayArgument(genericBasePayload))
        Assert.False(BindingAuxHandleQueries.HasSubstitutableOrFixedArrayArgument(genericBaseInt))

        let derived = MakeSourceClass("DerivedFromGeneric5144", importedBase: genericBasePayload)
        let echoParam = ParameterSymbol("value", payload)
        let matchEcho = ExternalClrOverrideResolver.FindMethod(
            derived,
            "Echo",
            ImmutableArray.Create(echoParam),
            payload,
            RefKind.None,
            ImmutableArray[TypeParameterSymbol].Empty,
            Accessibility.Public,
            isAsync: false,
            isAsyncVoid: false,
            isValueTask: false,
            isSuspending: false,
            resolver
        )
        Assert.NotNull(matchEcho.Member)
        Assert.Equal("Echo", matchEcho.Member!!.Name)

        // Multi-level generic hierarchy GenericMid[Payload] : GenericRoot[List[Payload]]
        let derivedMid = MakeSourceClass("DerivedMid5144", importedBase: genericMidPayload)
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](payload),
                out var listPayload,
                ctx
            )
        )
        let matchProduce = ExternalClrOverrideResolver.FindMethod(
            derivedMid,
            "Produce",
            ImmutableArray[ParameterSymbol].Empty,
            listPayload,
            RefKind.None,
            ImmutableArray[TypeParameterSymbol].Empty,
            Accessibility.Public,
            isAsync: false,
            isAsyncVoid: false,
            isValueTask: false,
            isSuspending: false,
            resolver
        )
        Assert.NotNull(matchProduce.Member)
        Assert.Equal("Produce", matchProduce.Member!!.Name)
    }

    @Fact
    func Round1_Finding2_NativeProtocolSafety_Inspects_NonGeneric_Metadata_Delegate_Invoke() {
        let img = BuildNativeProtoDelegateImage("NativeProtoDel5144")
        let set = BuildImageSetWithCustomImages(img)
        let mod = set.FindModule("NativeProtoDel5144")!!

        let markedDel = RequireType(mod, "NativeProtoDel5144.NonGenericCallback")
        let plainDel = RequireType(mod, "NativeProtoDel5144.PlainCallback")
        Assert.Null(markedDel.ClrType)
        Assert.True(markedDel.Kinds.IsDelegate)

        // Non-generic metadata delegate must inspect its Invoke signature even though ContainsDependency added it to seen.
        Assert.True(NativeProtocolSafety.ContainsSavedProtocol(markedDel))
        Assert.False(NativeProtocolSafety.ContainsSavedProtocol(plainDel))
    }

    @Fact
    func Round1_Finding3_And_Finding4_Metadata_ClosedHierarchy_Unification_And_ProtectedNested_Access() {
        using let fixture = CSharpFixture(`
            namespace System.Runtime.CompilerServices {
                [System.AttributeUsage(System.AttributeTargets.Class, Inherited = false)]
                public sealed class IsClosedTypeAttribute : System.Attribute { }
            }

            namespace ClosedHier5144 {
                [System.Runtime.CompilerServices.IsClosedType]
                public abstract class GenericClosed<T> { }

                public sealed class ArrLeaf<V> : GenericClosed<V[]> { }
                public sealed class IntLeaf : GenericClosed<int> { }

                [System.Runtime.CompilerServices.IsClosedType]
                public abstract class OuterClosed {
                    public sealed class PublicLeaf : OuterClosed { }

                    [System.Runtime.CompilerServices.IsClosedType]
                    protected abstract class ProtectedMid : OuterClosed { }

                    protected sealed class ProtectedGrandChild : ProtectedMid { }
                }
            }
        `)
        using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod = set.Modules.Single(
            (m MetadataModule) -> m.Identity.Name == Path.GetFileNameWithoutExtension(fixture.AssemblyPath)
        )
        let ctx = CompilationImportContext(set)

        // Finding 3: ArrLeaf<V> : GenericClosed<V[]> unified against GenericClosed<[]int32> -> ArrLeaf<int32>; IntLeaf -> Impossible.
        let genericClosedDef = RequireType(mod, "ClosedHier5144.GenericClosed`1")
        let arrLeafDef = RequireType(mod, "ClosedHier5144.ArrLeaf`1")
        let intLeafDef = RequireType(mod, "ClosedHier5144.IntLeaf")
        let intSlice = SliceTypeSymbol.Get(TypeSymbol.Int32)

        Assert.Equal(
            BindingAuxHandleQueries.MetadataClosedUnifyStatus.Matched,
            BindingAuxHandleQueries.TryInstantiateMetadataDerivedForBase(
                arrLeafDef,
                ImmutableArray.Create[TypeSymbol](intSlice),
                out var unifiedArrArgs
            )
        )
        Assert.Single(unifiedArrArgs)
        Assert.Equal(TypeSymbol.Int32, unifiedArrArgs[0])

        Assert.Equal(
            BindingAuxHandleQueries.MetadataClosedUnifyStatus.Impossible,
            BindingAuxHandleQueries.TryInstantiateMetadataDerivedForBase(
                intLeafDef,
                ImmutableArray.Create[TypeSymbol](intSlice),
                out _
            )
        )

        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                genericClosedDef,
                ImmutableArray.Create[TypeSymbol](intSlice),
                out var closedOfIntSlice,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                arrLeafDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var arrLeafInt,
                ctx
            )
        )
        let dummySyntax = SyntaxTree.Parse(SourceText.From("package Closed5144\n", "closed5144.gs")).Root
        let coveredArr = []BoundPattern?{
            BoundTypePattern(dummySyntax, closedOfIntSlice, arrLeafInt, LocalVariableSymbol("_", true, arrLeafInt))
        }
        Assert.True(
            ExhaustivenessAnalyzer.CoversAllVariants(closedOfIntSlice, coveredArr, ImmutableArray[StructSymbol].Empty)
        )

        // Finding 4: protected nested intermediate closed class must be descendable when caller has family access.
        let outerClosed = RequireType(mod, "ClosedHier5144.OuterClosed")
        let publicLeaf = RequireType(mod, "ClosedHier5144.OuterClosed+PublicLeaf")
        let grandChild = RequireType(mod, "ClosedHier5144.OuterClosed+ProtectedGrandChild")
        let coveredOuter = []BoundPattern?{
            BoundTypePattern(dummySyntax, outerClosed, publicLeaf, LocalVariableSymbol("_", true, publicLeaf)),
            BoundTypePattern(dummySyntax, outerClosed, grandChild, LocalVariableSymbol("_", true, grandChild))
        }
        // Outside subclass: ProtectedMid is inaccessible, so switch is NOT exhaustive.
        Assert.False(
            ExhaustivenessAnalyzer.CoversAllVariants(
                outerClosed,
                coveredOuter,
                ImmutableArray[StructSymbol].Empty,
                consumerAssemblyName: "OtherAssembly",
                canAccessProtected: nil,
                canAccessProtectedMetadata: (_ MetadataTypeSymbol) -> false
            )
        )
        // Inside subclass of OuterClosed: ProtectedMid IS accessible, so covering PublicLeaf + ProtectedGrandChild IS exhaustive.
        Assert.True(
            ExhaustivenessAnalyzer.CoversAllVariants(
                outerClosed,
                coveredOuter,
                ImmutableArray[StructSymbol].Empty,
                consumerAssemblyName: "OtherAssembly",
                canAccessProtected: nil,
                canAccessProtectedMetadata: (decl MetadataTypeSymbol) -> MetadataTypeSymbolQueries.AreSameDefinition(
                    decl,
                    outerClosed
                )
            )
        )
    }

    @Fact
    func Round1_Finding6_InterpolatedStringHandler_ReferenceOnly_HandleBacked_ForwardedArg() {
        using let refOnlyTagFixture = CSharpFixture(`
            namespace RefOnlyTag5144 {
                public sealed class RemoteTag { }
            }
        `)
        using let handlerFixture = CSharpFixture(`
            using System.Runtime.CompilerServices;

            namespace HandlerHost5144 {
                [InterpolatedStringHandler]
                public ref struct ObjectTagHandler {
                    public ObjectTagHandler(int literalLength, int formattedCount, object tag) { }
                    public void AppendLiteral(string s) { }
                }

                [InterpolatedStringHandler]
                public ref struct StringTagHandler {
                    public StringTagHandler(int literalLength, int formattedCount, string tag) { }
                    public void AppendLiteral(string s) { }
                }

                [InterpolatedStringHandler]
                public ref struct RefIntHandler {
                    public RefIntHandler(int literalLength, int formattedCount, ref int count) { }
                    public void AppendLiteral(string s) { }
                }

                public static class Logger {
                    public static void LogObj(object tag, [InterpolatedStringHandlerArgument("tag")] ObjectTagHandler h) { }
                    public static void LogStr(string tag, [InterpolatedStringHandlerArgument("tag")] StringTagHandler h) { }
                    public static void LogRef(ref int count, [InterpolatedStringHandlerArgument("count")] RefIntHandler h) { }
                }
            }
        `)
        using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{refOnlyTagFixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let tagMod = set.Modules.Single(
            (m MetadataModule) -> m.Identity.Name == Path.GetFileNameWithoutExtension(refOnlyTagFixture.AssemblyPath)
        )
        let remoteTag = RequireType(tagMod, "RefOnlyTag5144.RemoteTag")
        Assert.Null(remoteTag.ClrType)

        let handlerAsm = Assembly.LoadFrom(handlerFixture.AssemblyPath)
        let loggerType = handlerAsm.GetType("HandlerHost5144.Logger", throwOnError: true)!!
        let objMethod = loggerType.GetMethod("LogObj")!!
        let strMethod = loggerType.GetMethod("LogStr")!!
        let refMethod = loggerType.GetMethod("LogRef")!!
        let objParams = objMethod.GetParameters()
        let strParams = strMethod.GetParameters()
        let refParams = refMethod.GetParameters()

        let remoteTagVar = LocalVariableSymbol("tag", isReadOnly: true, remoteTag)
        let remoteTagExpr = BoundVariableExpression(nil, remoteTagVar)
        let dummyHandlerArg = BoundErrorExpression(nil)

        // By-value handle-backed RemoteTag with references: nil -> accepted for object, REJECTED for string!
        let objInfo = InterpolatedStringHandlerInfo.TryCreate(
            objParams[1].ParameterType,
            objParams[1],
            objParams,
            ImmutableArray.Create[BoundExpression](remoteTagExpr, dummyHandlerArg),
            receiver: nil,
            out _
        )
        Assert.NotNull(objInfo)

        let strInfo = InterpolatedStringHandlerInfo.TryCreate(
            strParams[1].ParameterType,
            strParams[1],
            strParams,
            ImmutableArray.Create[BoundExpression](remoteTagExpr, dummyHandlerArg),
            receiver: nil,
            out _
        )
        Assert.Null(strInfo)

        // By-ref handle-backed int32 with references: nil -> accepted for ref int!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let metaInt = RequireType(coreLib, "System.Int32")
        let countVar = LocalVariableSymbol("count", isReadOnly: false, metaInt)
        let countAddr = BoundAddressOfExpression(nil, BoundVariableExpression(nil, countVar))
        let refInfo = InterpolatedStringHandlerInfo.TryCreate(
            refParams[1].ParameterType,
            refParams[1],
            refParams,
            ImmutableArray.Create[BoundExpression](countAddr, dummyHandlerArg),
            receiver: nil,
            out _
        )
        Assert.NotNull(refInfo)
    }

    @Fact
    func Round1_Finding7_StructuralProjection_ReferenceOnly_HandleBacked_Source_And_Target() {
        using let fixture = CSharpFixture(`
            namespace RefOnlyProj5144 {
                public sealed class RemoteSource {
                    public int X;
                    public string Label { get; set; }
                }

                public sealed class RemoteTarget {
                    public RemoteTarget() { }
                    public int X;
                    public string Label { get; set; }
                }
            }
        `)
        using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod = set.Modules.Single(
            (m MetadataModule) -> m.Identity.Name == Path.GetFileNameWithoutExtension(fixture.AssemblyPath)
        )
        let remoteSrc = RequireType(mod, "RefOnlyProj5144.RemoteSource")
        let remoteTgt = RequireType(mod, "RefOnlyProj5144.RemoteTarget")
        Assert.Null(remoteSrc.ClrType)
        Assert.Null(remoteTgt.ClrType)

        // Works even with references: nil (pure metadata fallback for Conversion.Classify / CanProject)!
        Assert.True(StructuralProjectionPlanner.CanProject(remoteSrc, remoteTgt))
        Assert.True(
            StructuralProjectionPlanner.TryCreate(
                remoteSrc,
                remoteTgt,
                strict: true,
                explicitMemberNames: nil,
                out var planNoRef,
                out var failNoRef
            )
        )
        Assert.Null(failNoRef)
        Assert.NotNull(planNoRef)
        Assert.Equal(2, planNoRef.InitializerSlots.Length)

        // Also works with active ReferenceResolver threaded through!
        Assert.True(
            StructuralProjectionPlanner.TryCreate(
                remoteSrc,
                remoteTgt,
                strict: true,
                explicitMemberNames: nil,
                out var planWithRef,
                out var failWithRef,
                resolver
            )
        )
        Assert.Null(failWithRef)
        Assert.NotNull(planWithRef)
        Assert.NotNull(planWithRef.Construction.ClrConstructor)
        Assert.Equal(2, planWithRef.InitializerSlots.Length)
    }

    @Fact
    func Round1_Finding8_VariadicCarriers_Uses_ConversionClassifier_References_For_ReferenceOnly_Widget() {
        using let fixture = CSharpFixture(`
            namespace RefOnlyVar5144 {
                public sealed class RemoteWidget { }
            }
        `)
        using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let mod = set.Modules.Single(
            (m MetadataModule) -> m.Identity.Name == Path.GetFileNameWithoutExtension(fixture.AssemblyPath)
        )
        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let remoteWidget = RequireType(mod, "RefOnlyVar5144.RemoteWidget")
        Assert.Null(remoteWidget.ClrType)
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](remoteWidget),
                out var listOfWidget
            )
        )
        Assert.Null(listOfWidget.ClrType)

        // End-to-end compile with a variadic List[RemoteWidget] parameter in handles mode.
        let source = `
            package VarCarrier5144
            import System.Collections.Generic
            import RefOnlyVar5144

            func CountWidgets(ws ...List[RemoteWidget]) int32 {
                return ws.Count
            }

            func Run(a RemoteWidget, b RemoteWidget) int32 {
                return CountWidgets(a, b)
            }
        `
        let tree = SyntaxTree.Parse(SourceText.From(source, "var_carrier_5144.gs"))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        using let stream = MemoryStream()
        let result = compilation.Emit(
            peStream: stream,
            pdbStream: nil,
            refStream: nil,
            assemblyName: "VarCarrier5144",
            assemblyVersion: "1.0.0.0"
        )
        Assert.True(
            result.Success,
            string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}"))
        )
    }

    // -------------------------------------------------------------------------
    // 7. Round-2 Copilot review regression tests (Findings 1–5)
    // -------------------------------------------------------------------------

    @Fact
    func Round2_Finding1_And_Finding2_ThirtyLevel_SharedDag_Completes_In_LinearTime() {
        using let fixture = CSharpFixture(`
            namespace System.Runtime.CompilerServices {
                [System.AttributeUsage(System.AttributeTargets.Class, Inherited = false)]
                public sealed class IsClosedTypeAttribute : System.Attribute { }
            }

            namespace DagClosed5144 {
                [System.Runtime.CompilerServices.IsClosedType]
                public abstract class ClosedPair<A, B> { }

                public sealed class SamePairLeaf<T> : ClosedPair<T, T> { }
            }
        `)
        using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let mod = set.Modules.Single(
            (m MetadataModule) -> m.Identity.Name == Path.GetFileNameWithoutExtension(fixture.AssemblyPath)
        )
        let ctx = CompilationImportContext(set)

        let kvpDef = RequireType(coreLib, "System.Collections.Generic.KeyValuePair`2")
        let samePairLeaf = RequireType(mod, "DagClosed5144.SamePairLeaf`1")

        // Construct a 30-level shared binary DAG (31 distinct symbols, 2^30 > 1e9 unmemoized paths).
        var closedDag TypeSymbol = TypeSymbol.Int32
        var uncertainDag TypeSymbol = TypeParameterSymbol(
            "U",
            0,
            TypeParameterConstraint.Any,
            TypeParameterVariance.None
        )
        for var level = 0; level < 30; level++ {
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    kvpDef,
                    ImmutableArray.Create[TypeSymbol](closedDag, closedDag),
                    out var nextClosed,
                    ctx
                )
            )
            closedDag = nextClosed
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    kvpDef,
                    ImmutableArray.Create[TypeSymbol](uncertainDag, uncertainDag),
                    out var nextUncertain,
                    ctx
                )
            )
            uncertainDag = nextUncertain
        }

        // Finding 2: HasSubstitutableOrFixedArrayArgument must finish in O(N) on 30-level shared DAG.
        Assert.False(BindingAuxHandleQueries.HasSubstitutableOrFixedArrayArgument(closedDag))
        Assert.True(BindingAuxHandleQueries.HasSubstitutableOrFixedArrayArgument(uncertainDag))

        // Finding 1: unifying SamePairLeaf<T> : ClosedPair<T, T> against ClosedPair<D_30, string>
        // triggers ContainsUncertainClosedType(D_30) and must finish in O(N) returning Impossible / Unspeakable.
        Assert.Equal(
            BindingAuxHandleQueries.MetadataClosedUnifyStatus.Impossible,
            BindingAuxHandleQueries.TryInstantiateMetadataDerivedForBase(
                samePairLeaf,
                ImmutableArray.Create[TypeSymbol](closedDag, TypeSymbol.String),
                out _
            )
        )
        Assert.Equal(
            BindingAuxHandleQueries.MetadataClosedUnifyStatus.Unspeakable,
            BindingAuxHandleQueries.TryInstantiateMetadataDerivedForBase(
                samePairLeaf,
                ImmutableArray.Create[TypeSymbol](uncertainDag, TypeSymbol.String),
                out _
            )
        )
    }

    @Fact
    func Round2_Finding3_CovariantReturnOverride_Rejects_Mismatched_GenericBase_In_Mlc_And_Handles() {
        using let fixture = CSharpFixture(`
            using System.Collections.Generic;

            namespace CovariantOverride5144 {
                public abstract class CovariantPropBase {
                    public abstract List<int> Items { get; }
                }
            }
        `)
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let modeOverride = MetadataModel.Override(mode)
            using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            var baseType TypeSymbol
            var listOfInt TypeSymbol
            var listOfStr TypeSymbol
            if mode == MetadataModelMode.Handles {
                let set = resolver.ImageSet!!
                let coreLib = set.FindModule("System.Private.CoreLib")!!
                let mod = set.Modules.Single(
                    (m MetadataModule) -> m.Identity.Name == Path.GetFileNameWithoutExtension(fixture.AssemblyPath)
                )
                baseType = RequireType(mod, "CovariantOverride5144.CovariantPropBase")
                let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
                Assert.True(
                    MetadataTypeSubstitution.TryConstruct(
                        set,
                        listDef,
                        ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                        out listOfInt
                    )
                )
                Assert.True(
                    MetadataTypeSubstitution.TryConstruct(
                        set,
                        listDef,
                        ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                        out listOfStr
                    )
                )
            } else {
                Assert.True(resolver.TryResolveType("CovariantOverride5144.CovariantPropBase", out var baseClr))
                Assert.True(resolver.TryResolveType("System.Collections.Generic.List`1", out var listClr))
                baseType = ImportedTypeSymbol.Get(baseClr)
                listOfInt = ImportedTypeSymbol.GetConstructed(
                    listClr.MakeGenericType(resolver.GetCoreType("System.Int32")),
                    listClr,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
                )
                listOfStr = ImportedTypeSymbol.GetConstructed(
                    listClr.MakeGenericType(resolver.GetCoreType("System.String")),
                    listClr,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
                )
            }

            let derivedHolder = MakeSourceClass("Holder5144", importedBase: baseType)
            let wrongListSubclass = MakeSourceClass("StringListSubclass5144", importedBase: listOfStr)
            let rightListSubclass = MakeSourceClass("IntListSubclass5144", importedBase: listOfInt)

            let badMatch = ExternalClrOverrideResolver.FindProperty(
                derivedHolder,
                "Items",
                ImmutableArray[ParameterSymbol].Empty,
                wrongListSubclass,
                hasGetter: true,
                hasSetter: false,
                isInitOnly: false,
                Accessibility.Public,
                Accessibility.Public,
                resolver
            )
            Assert.Null(badMatch.Member)

            let goodMatch = ExternalClrOverrideResolver.FindProperty(
                derivedHolder,
                "Items",
                ImmutableArray[ParameterSymbol].Empty,
                rightListSubclass,
                hasGetter: true,
                hasSetter: false,
                isInitOnly: false,
                Accessibility.Public,
                Accessibility.Public,
                resolver
            )
            Assert.NotNull(goodMatch.Member)
            Assert.Equal("Items", goodMatch.Member!!.Name)
        }
    }

    @Fact
    func Round2_Finding4_InterpolatedStringHandler_Rejects_Ref_RemoteTag_For_Ref_Int() {
        using let refOnlyTagFixture = CSharpFixture(`
            namespace RefOnlyByRefTag5144 {
                public sealed class RemoteTag { }
            }
        `)
        using let handlerFixture = CSharpFixture(`
            using System.Runtime.CompilerServices;

            namespace ByRefHandlerHost5144 {
                [InterpolatedStringHandler]
                public ref struct RefIntHandler {
                    public RefIntHandler(int literalLength, int formattedCount, ref int count) { }
                    public void AppendLiteral(string s) { }
                }

                public static class Logger {
                    public static void LogRef(ref int count, [InterpolatedStringHandlerArgument("count")] RefIntHandler h) { }
                }
            }
        `)
        using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{refOnlyTagFixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let tagMod = set.Modules.Single(
            (m MetadataModule) -> m.Identity.Name == Path.GetFileNameWithoutExtension(refOnlyTagFixture.AssemblyPath)
        )
        let remoteTag = RequireType(tagMod, "RefOnlyByRefTag5144.RemoteTag")
        Assert.Null(remoteTag.ClrType)

        let handlerAsm = Assembly.LoadFrom(handlerFixture.AssemblyPath)
        let loggerType = handlerAsm.GetType("ByRefHandlerHost5144.Logger", throwOnError: true)!!
        let refMethod = loggerType.GetMethod("LogRef")!!
        let refParams = refMethod.GetParameters()

        let tagVar = LocalVariableSymbol("tag", isReadOnly: false, remoteTag)
        let tagAddr = BoundAddressOfExpression(nil, BoundVariableExpression(nil, tagVar))
        Assert.IsType[ByRefTypeSymbol](tagAddr.Type)

        // ref RemoteTag (ByRefTypeSymbol wrapping handle-backed reference-only type) MUST be rejected for ref int!
        let rejected = InterpolatedStringHandlerInfo.TryCreate(
            refParams[1].ParameterType,
            refParams[1],
            refParams,
            ImmutableArray.Create[BoundExpression](tagAddr, BoundErrorExpression(nil)),
            receiver: nil,
            out _
        )
        Assert.Null(rejected)
    }

    @Fact
    func Round2_Finding5_StructuralProjection_OverloadedMetadataConstructors_Selects_Convertible_Ctor() {
        using let fixture = CSharpFixture(`
            namespace RefOnlyCtorOverload5144 {
                public sealed class IntSource {
                    public int value;
                }

                public sealed class OverloadedTarget {
                    public OverloadedTarget(int value) { }
                    public OverloadedTarget(string value) { }
                }
            }
        `)
        using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod = set.Modules.Single(
            (m MetadataModule) -> m.Identity.Name == Path.GetFileNameWithoutExtension(fixture.AssemblyPath)
        )
        let intSource = RequireType(mod, "RefOnlyCtorOverload5144.IntSource")
        let overloadedTarget = RequireType(mod, "RefOnlyCtorOverload5144.OverloadedTarget")
        Assert.Null(intSource.ClrType)
        Assert.Null(overloadedTarget.ClrType)

        // Resolver-free metadata path must check conversions and select OverloadedTarget(int value) unambiguously.
        Assert.True(StructuralProjectionPlanner.CanProject(intSource, overloadedTarget))
        Assert.True(
            StructuralProjectionPlanner.TryCreate(
                intSource,
                overloadedTarget,
                strict: true,
                explicitMemberNames: nil,
                out var plan,
                out var failure
            )
        )
        Assert.Null(failure)
        Assert.NotNull(plan)
        Assert.Single(plan.ConstructorSlots)
        Assert.Equal("value", plan.ConstructorSlots[0].Name)
        Assert.Equal(TypeSymbol.Int32, plan.ConstructorSlots[0].TargetType)
    }

    // -------------------------------------------------------------------------
    // 8. Round-3 Copilot review regression tests (Findings 1–6)
    // -------------------------------------------------------------------------

    @Fact
    func Round3_Finding1_ThirtyLevel_SharedDag_VisitedSets_Run_In_LinearTime() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let ctx = CompilationImportContext(set)

        let tuple2Def = RequireType(coreLib, "System.Tuple`2")
        var dag TypeSymbol = TypeSymbol.String
        for var level = 0; level < 30; level++ {
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    tuple2Def,
                    ImmutableArray.Create[TypeSymbol](dag, dag),
                    out var nextDag,
                    ctx
                )
            )
            dag = nextDag
        }
        Assert.Null(dag.ClrType)

        // Both BFS walks must use canonical O(arity) MetadataTypeVisitKey instead of tree-expanding MetadataTypeKeys.Of.
        Assert.False(BindingAuxHandleQueries.TryGetSelectableElement(dag, out _))
        Assert.True(BindingAuxHandleQueries.IsImportedBaseAssignableToReflectionType(dag, typeof(object)))
        Assert.False(BindingAuxHandleQueries.IsImportedBaseAssignableToReflectionType(dag, typeof(string)))
    }

    @Fact
    func Round3_Finding2_ConstrainedGeneric_StructuralProjection_Retains_Executable_Reflection_Identities() {
        using let fixture = CSharpFixture(`
            namespace ConstrainedProj5144 {
                public interface IContract { }

                public sealed class ConstrainedBox<T> where T : IContract {
                    public T Value { get; set; }
                    public int Tag { get; set; }
                    public ConstrainedBox(T Value) {
                        this.Value = Value;
                    }
                }

                public sealed class StructBox<T> where T : struct {
                    public T Value { get; set; }
                    public int Tag { get; set; }
                    public StructBox(T Value) {
                        this.Value = Value;
                    }
                }
            }
        `)
        using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod = set.Modules.Single(
            (m MetadataModule) -> m.Identity.Name == Path.GetFileNameWithoutExtension(fixture.AssemblyPath)
        )
        let ctx = CompilationImportContext(set)

        let contractDef = RequireType(mod, "ConstrainedProj5144.IContract")
        let boxDef = RequireType(mod, "ConstrainedProj5144.ConstrainedBox`1")
        let structBoxDef = RequireType(mod, "ConstrainedProj5144.StructBox`1")
        let localItem = MakeSourceClass("LocalContractImpl5144")
        localItem.SetImplementedClrInterfaces(ImmutableArray.Create[TypeSymbol](contractDef))
        let localVal = MakeSourceStructWithFields("LocalVal5144", ImmutableArray[FieldSymbol].Empty)

        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                boxDef,
                ImmutableArray.Create[TypeSymbol](localItem),
                out var boxOfLocal,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                structBoxDef,
                ImmutableArray.Create[TypeSymbol](localVal),
                out var structBoxOfLocal,
                ctx
            )
        )
        Assert.Null(boxOfLocal.ClrType)
        Assert.Null(structBoxOfLocal.ClrType)

        let srcStruct = MakeSourceStructWithFields(
            "LocalBoxSource5144",
            ImmutableArray.Create(
                FieldSymbol("Value", localItem, Accessibility.Public),
                FieldSymbol("Tag", TypeSymbol.Int32, Accessibility.Public)
            )
        )
        Assert.True(
            StructuralProjectionPlanner.TryCreate(
                srcStruct,
                boxOfLocal,
                strict: true,
                explicitMemberNames: nil,
                out var plan,
                out var failure,
                resolver
            )
        )
        Assert.Null(failure)
        Assert.NotNull(plan)
        Assert.NotNull(plan.Construction.ClrConstructor)
        Assert.Single(plan.ConstructorSlots)
        Assert.Single(plan.InitializerSlots)
        Assert.NotNull(plan.InitializerSlots[0].TargetClrMember)

        let srcValStruct = MakeSourceStructWithFields(
            "LocalValBoxSource5144",
            ImmutableArray.Create(
                FieldSymbol("Value", localVal, Accessibility.Public),
                FieldSymbol("Tag", TypeSymbol.Int32, Accessibility.Public)
            )
        )
        Assert.True(
            StructuralProjectionPlanner.TryCreate(
                srcValStruct,
                structBoxOfLocal,
                strict: true,
                explicitMemberNames: nil,
                out var valPlan,
                out var valFailure,
                resolver
            )
        )
        Assert.Null(valFailure)
        Assert.NotNull(valPlan)
        Assert.NotNull(valPlan.Construction.ClrConstructor)
        Assert.Single(valPlan.ConstructorSlots)
        Assert.Single(valPlan.InitializerSlots)
        Assert.NotNull(valPlan.InitializerSlots[0].TargetClrMember)

        // End-to-end compile and PE emit of both `ConstrainedBox[LocalImpl]` and `StructBox[LocalVal]` in handles mode.
        let source = `
            package ConstrainedProjEmit5144
            import ConstrainedProj5144

            class LocalImpl : IContract { }

            struct LocalVal {
                var N int32
            }

            struct LocalInput {
                var Value LocalImpl
                var Tag int32
            }

            struct LocalValInput {
                var Value LocalVal
                var Tag int32
            }

            func Project(input LocalInput) ConstrainedBox[LocalImpl] {
                return input
            }

            func ProjectVal(input LocalValInput) StructBox[LocalVal] {
                return input
            }
        `
        let tree = SyntaxTree.Parse(SourceText.From(source, "constrained_proj_5144.gs"))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        using let stream = MemoryStream()
        let result = compilation.Emit(
            peStream: stream,
            pdbStream: nil,
            refStream: nil,
            assemblyName: "ConstrainedProjEmit5144",
            assemblyVersion: "1.0.0.0"
        )
        Assert.True(
            result.Success,
            string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}"))
        )
        Assert.NotEmpty(stream.ToArray())
    }

    @Fact
    func Round3_Finding3_MetadataAttribute_ParameterName_Selects_Applicable_Constructor_Overload() {
        using let fixture = CSharpFixture(`
            using System;

            namespace AttrOverload5144 {
                [AttributeUsage(AttributeTargets.All)]
                public sealed class KeywordParamAttribute : Attribute {
                    public KeywordParamAttribute(int @class) { }
                    public KeywordParamAttribute(string class_) { }
                }
            }
        `)
        using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod = set.Modules.Single(
            (m MetadataModule) -> m.Identity.Name == Path.GetFileNameWithoutExtension(fixture.AssemblyPath)
        )
        let attrType = RequireType(mod, "AttrOverload5144.KeywordParamAttribute")
        Assert.Null(attrType.ClrType)

        let annTree = SyntaxTree.Parse(
            SourceText.From("package Attr5144\n@KeywordParam(class_: \"text\")\nclass C {}", "attr5144.gs")
        )
        let annSyntax = annTree.Root.DescendantNodes().OfType[AnnotationSyntax]().First()

        // @KeywordParam(class_: "text") MUST select .ctor(string class_) -> metadata name "class_", NOT "class"!
        let strArg = BoundAttributeArgument("class_", "text", TypeSymbol.String)
        let strAttr = BoundAttribute(
            annSyntax,
            attrType,
            AttributeTargetKind.Type,
            ImmutableArray.Create(strArg),
            ImmutableArray[BoundAttributeArgument].Empty
        )
        Assert.Equal("class_", strAttr.GetConstructorParameterMetadataName(strArg))

        // @KeywordParam(class_: 42) MUST select .ctor(int @class) -> metadata name "class"!
        let intArg = BoundAttributeArgument("class_", 42, TypeSymbol.Int32)
        let intAttr = BoundAttribute(
            annSyntax,
            attrType,
            AttributeTargetKind.Type,
            ImmutableArray.Create(intArg),
            ImmutableArray[BoundAttributeArgument].Empty
        )
        Assert.Equal("class", intAttr.GetConstructorParameterMetadataName(intArg))
    }

    @Fact
    func Round3_Finding4_DerivesFromReflectionType_Matches_Complete_Closed_Conversion_Owner() {
        using let fixture = CSharpFixture(`
            namespace ConvOwner5144 {
                public sealed class WrapBox<T> {
                    public T Value;
                    public static implicit operator WrapBox<T>(T value) => new WrapBox<T> { Value = value };
                }
            }
        `)
        using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let mod = set.Modules.Single(
            (m MetadataModule) -> m.Identity.Name == Path.GetFileNameWithoutExtension(fixture.AssemblyPath)
        )
        let ctx = CompilationImportContext(set)

        let wrapBoxDef = RequireType(mod, "ConvOwner5144.WrapBox`1")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                wrapBoxDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var metaWrapInt,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                wrapBoxDef,
                ImmutableArray.Create[TypeSymbol](metaWrapInt),
                out var metaWrapOfWrapInt,
                ctx
            )
        )
        Assert.Null(metaWrapInt.ClrType)
        Assert.Null(metaWrapOfWrapInt.ClrType)

        Assert.True(resolver.TryResolveType("ConvOwner5144.WrapBox`1", out var clrWrapOpen))
        let clrWrapInt = clrWrapOpen.MakeGenericType(resolver.GetCoreType("System.Int32"))
        let clrWrapOfWrapInt = clrWrapOpen.MakeGenericType(clrWrapInt)

        // WrapBox<int> MUST NOT match closed declaring owner WrapBox<WrapBox<int>>!
        Assert.False(BindingAuxHandleQueries.DerivesFromReflectionType(metaWrapInt, clrWrapOfWrapInt))
        Assert.True(BindingAuxHandleQueries.DerivesFromReflectionType(metaWrapOfWrapInt, clrWrapOfWrapInt))
        Assert.True(BindingAuxHandleQueries.DerivesFromReflectionType(metaWrapInt, clrWrapInt))
    }

    @Fact
    func Round3_Finding5_And_Finding6_CovariantReturn_SourceRefArg_And_ContravariantInterface() {
        using let fixture = CSharpFixture(`
            using System.Collections.Generic;

            namespace VarianceReturn5144 {
                public abstract class EnumerableBase {
                    public abstract IEnumerable<object> Items { get; }
                }

                public abstract class ComparerBase {
                    public abstract IComparer<string> Comp { get; }
                }

                public class ObjectComparer : IComparer<object> {
                    public int Compare(object x, object y) => 0;
                }

                public class IntComparer : IComparer<int> {
                    public int Compare(int x, int y) => 0;
                }
            }
        `)
        using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let mod = set.Modules.Single(
            (m MetadataModule) -> m.Identity.Name == Path.GetFileNameWithoutExtension(fixture.AssemblyPath)
        )
        let ctx = CompilationImportContext(set)

        // Finding 5: `DerivedList : List[Local]` as covariant property return for `IEnumerable[object]`.
        let enumBase = RequireType(mod, "VarianceReturn5144.EnumerableBase")
        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let localRef = MakeSourceClass("LocalRefItem5144")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](localRef),
                out var listOfLocal,
                ctx
            )
        )
        let enumHolder = MakeSourceClass("EnumHolder5144", importedBase: enumBase)
        let derivedList = MakeSourceClass("DerivedLocalList5144", importedBase: listOfLocal)
        let enumMatch = ExternalClrOverrideResolver.FindProperty(
            enumHolder,
            "Items",
            ImmutableArray[ParameterSymbol].Empty,
            derivedList,
            hasGetter: true,
            hasSetter: false,
            isInitOnly: false,
            Accessibility.Public,
            Accessibility.Public,
            resolver
        )
        Assert.NotNull(enumMatch.Member)
        Assert.Equal("Items", enumMatch.Member!!.Name)

        // Finding 6: `DerivedObjComp : ObjectComparer` (implements `IComparer<object>`) overrides `IComparer<string>` via `in` variance.
        let compBase = RequireType(mod, "VarianceReturn5144.ComparerBase")
        let objComp = RequireType(mod, "VarianceReturn5144.ObjectComparer")
        let intComp = RequireType(mod, "VarianceReturn5144.IntComparer")
        let compHolder = MakeSourceClass("CompHolder5144", importedBase: compBase)
        let derivedObjComp = MakeSourceClass("DerivedObjComp5144", importedBase: objComp)
        let derivedIntComp = MakeSourceClass("DerivedIntComp5144", importedBase: intComp)

        let goodCompMatch = ExternalClrOverrideResolver.FindProperty(
            compHolder,
            "Comp",
            ImmutableArray[ParameterSymbol].Empty,
            derivedObjComp,
            hasGetter: true,
            hasSetter: false,
            isInitOnly: false,
            Accessibility.Public,
            Accessibility.Public,
            resolver
        )
        Assert.NotNull(goodCompMatch.Member)
        Assert.Equal("Comp", goodCompMatch.Member!!.Name)

        let badCompMatch = ExternalClrOverrideResolver.FindProperty(
            compHolder,
            "Comp",
            ImmutableArray[ParameterSymbol].Empty,
            derivedIntComp,
            hasGetter: true,
            hasSetter: false,
            isInitOnly: false,
            Accessibility.Public,
            Accessibility.Public,
            resolver
        )
        Assert.Null(badCompMatch.Member)
    }

    // -------------------------------------------------------------------------
    // 9. Round-4 Copilot review regression tests (Findings 1–5)
    // -------------------------------------------------------------------------

    @Fact
    func Round4_Finding1_Finding3_Finding4_And_Finding5_CovariantReturn_Variance_EdgeCases() {
        using let fixture = CSharpFixture(`
            using System;
            using System.Collections.Generic;

            namespace Round4Variance5144 {
                public abstract class ComparableEnumBase {
                    public abstract IEnumerable<IComparable> Items { get; }
                }

                public abstract class ObjectEnumBase {
                    public abstract IEnumerable<object> Items { get; }
                }

                public abstract class StringArrayComparerBase {
                    public abstract IComparer<string[]> Comp { get; }
                }

                public class ObjectArrayComparer : IComparer<object[]> {
                    public int Compare(object[] x, object[] y) => 0;
                }

                public abstract class EnumStringComparerBase {
                    public abstract IComparer<IEnumerable<string>> Comp { get; }
                }

                public class EnumObjectComparer : IComparer<IEnumerable<object>> {
                    public int Compare(IEnumerable<object> x, IEnumerable<object> y) => 0;
                }
            }
        `)
        using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let mod = set.Modules.Single(
            (m MetadataModule) -> m.Identity.Name == Path.GetFileNameWithoutExtension(fixture.AssemblyPath)
        )
        let ctx = CompilationImportContext(set)

        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let icompDef = RequireType(coreLib, "System.IComparable")
        let idispDef = RequireType(coreLib, "System.IDisposable")

        // Finding 1: `[T IComparable]` (without reference-type proof) MUST be rejected for `IEnumerable[IComparable]`;
        // `[T class, IComparable]` MUST be accepted.
        let compEnumBase = RequireType(mod, "Round4Variance5144.ComparableEnumBase")
        let compEnumHolder = MakeSourceClass("CompEnumHolder5144", importedBase: compEnumBase)

        let tpUnproven = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        tpUnproven.ClrInterfaceConstraint = icompDef
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](tpUnproven),
                out var listOfUnprovenT,
                ctx
            )
        )
        let derivedUnproven = MakeSourceClass("DerivedUnproven5144", importedBase: listOfUnprovenT)
        let unprovenMatch = ExternalClrOverrideResolver.FindProperty(
            compEnumHolder,
            "Items",
            ImmutableArray[ParameterSymbol].Empty,
            derivedUnproven,
            hasGetter: true,
            hasSetter: false,
            isInitOnly: false,
            Accessibility.Public,
            Accessibility.Public,
            resolver
        )
        Assert.Null(unprovenMatch.Member)

        let tpRef = TypeParameterSymbol("TRef", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        tpRef.HasReferenceTypeConstraint = true
        tpRef.ClrInterfaceConstraint = icompDef
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](tpRef),
                out var listOfRefT,
                ctx
            )
        )
        let derivedRef = MakeSourceClass("DerivedRef5144", importedBase: listOfRefT)
        let refMatch = ExternalClrOverrideResolver.FindProperty(
            compEnumHolder,
            "Items",
            ImmutableArray[ParameterSymbol].Empty,
            derivedRef,
            hasGetter: true,
            hasSetter: false,
            isInitOnly: false,
            Accessibility.Public,
            Accessibility.Public,
            resolver
        )
        Assert.NotNull(refMatch.Member)
        Assert.Equal("Items", refMatch.Member!!.Name)

        // Finding 3: handle-backed interface `IDisposable` has no BaseType; `List[IDisposable]` MUST override `IEnumerable[object]`.
        let objEnumBase = RequireType(mod, "Round4Variance5144.ObjectEnumBase")
        let objEnumHolder = MakeSourceClass("ObjEnumHolder5144", importedBase: objEnumBase)
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](idispDef),
                out var listOfIDisp,
                ctx
            )
        )
        let derivedDispList = MakeSourceClass("DerivedDispList5144", importedBase: listOfIDisp)
        let dispMatch = ExternalClrOverrideResolver.FindProperty(
            objEnumHolder,
            "Items",
            ImmutableArray[ParameterSymbol].Empty,
            derivedDispList,
            hasGetter: true,
            hasSetter: false,
            isInitOnly: false,
            Accessibility.Public,
            Accessibility.Public,
            resolver
        )
        Assert.NotNull(dispMatch.Member)
        Assert.Equal("Items", dispMatch.Member!!.Name)

        // Finding 4: `ObjectArrayComparer : IComparer<object[]>` overrides `IComparer<string[]>` via array covariance in contravariant slot.
        let strArrCompBase = RequireType(mod, "Round4Variance5144.StringArrayComparerBase")
        let objArrComp = RequireType(mod, "Round4Variance5144.ObjectArrayComparer")
        let strArrHolder = MakeSourceClass("StrArrHolder5144", importedBase: strArrCompBase)
        let derivedArrComp = MakeSourceClass("DerivedArrComp5144", importedBase: objArrComp)
        let arrCompMatch = ExternalClrOverrideResolver.FindProperty(
            strArrHolder,
            "Comp",
            ImmutableArray[ParameterSymbol].Empty,
            derivedArrComp,
            hasGetter: true,
            hasSetter: false,
            isInitOnly: false,
            Accessibility.Public,
            Accessibility.Public,
            resolver
        )
        Assert.NotNull(arrCompMatch.Member)
        Assert.Equal("Comp", arrCompMatch.Member!!.Name)

        // Finding 5: `EnumObjectComparer : IComparer<IEnumerable<object>>` overrides `IComparer<IEnumerable<string>>` (same-definition variance).
        let enumStrCompBase = RequireType(mod, "Round4Variance5144.EnumStringComparerBase")
        let enumObjComp = RequireType(mod, "Round4Variance5144.EnumObjectComparer")
        let enumStrHolder = MakeSourceClass("EnumStrHolder5144", importedBase: enumStrCompBase)
        let derivedEnumComp = MakeSourceClass("DerivedEnumComp5144", importedBase: enumObjComp)
        let enumCompMatch = ExternalClrOverrideResolver.FindProperty(
            enumStrHolder,
            "Comp",
            ImmutableArray[ParameterSymbol].Empty,
            derivedEnumComp,
            hasGetter: true,
            hasSetter: false,
            isInitOnly: false,
            Accessibility.Public,
            Accessibility.Public,
            resolver
        )
        Assert.NotNull(enumCompMatch.Member)
        Assert.Equal("Comp", enumCompMatch.Member!!.Name)
    }

    @Fact
    func Round4_Finding2_MetadataArray_GetElementPositions_Preserves_GS0612_And_RecursiveQueries() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!

        let nullableString = NullableTypeSymbol.Get(TypeSymbol.String)
        let metaNullableStrArr = MetadataArrayTypeSymbol(nullableString, isVector: true, set)
        let sliceNonNullStr = SliceTypeSymbol.Get(TypeSymbol.String)

        // GetElementPositions must expose MetadataArrayTypeSymbol.ElementType.
        let positions = metaNullableStrArr.GetElementPositions()
        Assert.Single(positions)
        Assert.Equal(nullableString, positions[0])

        // ByRefStorageMatching must report nestedMismatch = true for `[]string` passed to `ref string?[]` (GS0612).
        Assert.True(
            ByRefStorageMatching.AreSameStorageType(
                sliceNonNullStr,
                metaNullableStrArr,
                out _,
                out _,
                out var nestedMismatch
            )
        )
        Assert.True(nestedMismatch)

        // Recursive queries in BindingAuxHandleQueries must also traverse MetadataArrayTypeSymbol elements.
        let localSource = MakeSourceClass("LocalArrayElem5144")
        let metaLocalArr = MetadataArrayTypeSymbol(localSource, isVector: true, set)
        Assert.True(BindingAuxHandleQueries.HasSubstitutableOrFixedArrayArgument(metaLocalArr))
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    shared {
        private let DotClrTypePattern Regex = Regex("\\.ClrType\\b", RegexOptions.Compiled)
        private let PatternClrTypePattern Regex = Regex("\\bClrType\\s*:", RegexOptions.Compiled)

        private func MakeSourceStructWithFields(name string, fields ImmutableArray[FieldSymbol]) StructSymbol {
            let tree = SyntaxTree.Parse(SourceText.From("package Test5144\nstruct $name {}", "test_s.gs"))
            let decl = tree.Root.Members.OfType[StructDeclarationSyntax]().First()
            return StructSymbol(
                name,
                fields,
                Accessibility.Public,
                decl,
                "Test5144",
                isData: false,
                isInline: false,
                isClass: false
            )
        }

        private func MakeSourceClass(name string, importedBase TypeSymbol? = nil) StructSymbol {
            let tree = SyntaxTree.Parse(SourceText.From("package Test5144\nclass $name {}", "test.gs"))
            let decl = tree.Root.Members.OfType[StructDeclarationSyntax]().First()
            let sym = StructSymbol(
                name,
                ImmutableArray[FieldSymbol].Empty,
                Accessibility.Public,
                decl,
                "Test5144",
                isData: false,
                isInline: false,
                isClass: true
            )
            if importedBase != nil {
                sym.SetImportedBaseType(importedBase)
            }
            return sym
        }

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

        private func SerializePe(mb MetadataBuilder) []uint8 {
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

        private func BuildNativeProtoDelegateImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, _) = InitBuilder(assemblyName)
            let multicastRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("MulticastDelegate")
            )
            let cfrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("CompilerFeatureRequiredAttribute")
            )
            let cfrCtorSig = BlobBuilder()
            BlobEncoder(cfrCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().String()
                )
            let cfrCtor = mb.AddMemberReference(cfrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(cfrCtorSig))

            // 1. IMarkedProto carrying [CompilerFeatureRequired("GSharp.NativeProtocols.CoreV1")]
            let markedProto = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("NativeProtoDel5144"),
                mb.GetOrAddString("IMarkedProto"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let cfrBlob = BlobBuilder()
            cfrBlob.WriteUInt16(0x0001)
            cfrBlob.WriteSerializedString("GSharp.NativeProtocols.CoreV1")
            cfrBlob.WriteUInt16(0)
            let _ = mb.AddCustomAttribute(markedProto, cfrCtor, mb.GetOrAddBlob(cfrBlob))

            // 2. NonGenericCallback : MulticastDelegate { void Invoke(IMarkedProto p) }
            let markedInvokeSig = BlobBuilder()
            BlobEncoder(markedInvokeSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Type(markedProto, isValueType: false)
                )
            let mMarkedInvoke = mb.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.HideBySig |
                    MethodAttributes.NewSlot |
                    MethodAttributes.Virtual,
                MethodImplAttributes.Runtime,
                mb.GetOrAddString("Invoke"),
                mb.GetOrAddBlob(markedInvokeSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Sealed,
                mb.GetOrAddString("NativeProtoDel5144"),
                mb.GetOrAddString("NonGenericCallback"),
                multicastRef,
                MetadataTokens.FieldDefinitionHandle(1),
                mMarkedInvoke
            )

            // 3. PlainCallback : MulticastDelegate { void Invoke(int x) }
            let plainInvokeSig = BlobBuilder()
            BlobEncoder(plainInvokeSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Int32()
                )
            let mPlainInvoke = mb.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.HideBySig |
                    MethodAttributes.NewSlot |
                    MethodAttributes.Virtual,
                MethodImplAttributes.Runtime,
                mb.GetOrAddString("Invoke"),
                mb.GetOrAddBlob(plainInvokeSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Sealed,
                mb.GetOrAddString("NativeProtoDel5144"),
                mb.GetOrAddString("PlainCallback"),
                multicastRef,
                MetadataTokens.FieldDefinitionHandle(1),
                mPlainInvoke
            )

            return SerializePe(mb)
        }

        private func BuildUnsignedFrameworkSpoofImage(assemblyName string) []uint8 {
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

        private func BuildThirdPartyTypesImage(assemblyName string) []uint8 {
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
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.HideBySig |
                    MethodAttributes.NewSlot,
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
