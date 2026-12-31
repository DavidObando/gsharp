// <copyright file="PInvokeBinder.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection
import System.Runtime.InteropServices

/// Helpers for validating and extracting P/Invoke metadata from a function
/// declaration. Recognises both the classic `@DllImport` shape
/// (ADR-0086 / issue #727) and the modern `@LibraryImport`
/// source-generator-flavored shape (ADR-0092 / issue #758). Also owns the
/// per-parameter `@MarshalAs(UnmanagedType.…)` validation pass
/// (ADR-0096 / issue #762).
internal shared class PInvokeBinder {
    /// When [`function`](paramref) carries an `@DllImport` or
    /// `@LibraryImport` annotation, validates the declaration shape and attaches
    /// candidate import metadata. The post-declaration interop pass validates
    /// signatures against complete source layouts and field descriptors, and
    /// discards import metadata for invalid signatures.
    /// @param function The function symbol being declared.
    /// @param syntax The originating function declaration syntax.
    /// @param diagnostics The diagnostics bag for this binder.
    /// @returns `true` when the function is a P/Invoke (with or without errors); `false` when no recognised
    /// P/Invoke attribute is present.
    internal func TryAttachPInvokeMetadata(
        function FunctionSymbol,
        syntax FunctionDeclarationSyntax,
        diagnostics DiagnosticBag
    ) bool {
        let dllImport BoundAttribute? = KnownAttributes.FindDllImport(function.Attributes)
        let libraryImport BoundAttribute? = KnownAttributes.FindLibraryImport(function.Attributes)
        if dllImport == nil && libraryImport == nil {
            return false
        }
        let identifierLocation = syntax.Identifier.Location
        // ADR-0092 / issue #758: the two attribute shapes are mutually exclusive.
        if dllImport != nil && libraryImport != nil {
            diagnostics.ReportPInvokeMixedDllAndLibraryImport(identifierLocation, function.Name)
        }
        let isLibraryImport = libraryImport != nil && dllImport == nil
        let attribute = if isLibraryImport { libraryImport } else { (dllImport ?? libraryImport) }
        let attributeName = if isLibraryImport { "LibraryImport" } else { "DllImport" }
        // Validate function shape: no body, no instance/static-receiver,
        // no async, no generic, no extension, no ref-return. These rules
        // mirror ADR-0086 §1 / ADR-0092 §1 — the v1 surface area is identical
        // across the two attribute shapes.
        if syntax.Body != nil {
            diagnostics.ReportPInvokeMustNotHaveBody(syntax.Body.Location, function.Name)
        }
        if function.IsAsync {
            diagnostics.ReportDllImportInvalidFunctionShape(
                identifierLocation,
                attributeName,
                function.Name,
                "async functions are not supported"
            )
        }
        if function.IsGeneric {
            diagnostics.ReportDllImportInvalidFunctionShape(
                identifierLocation,
                attributeName,
                function.Name,
                "generic functions are not supported"
            )
        }
        if function.IsExtension {
            diagnostics.ReportDllImportInvalidFunctionShape(
                identifierLocation,
                attributeName,
                function.Name,
                "extension functions are not supported"
            )
        }
        if function.IsInstanceMethod {
            diagnostics.ReportDllImportInvalidFunctionShape(
                identifierLocation,
                attributeName,
                function.Name,
                "instance methods are not supported"
            )
        }
        // ADR-0086 / issue #1203: a P/Invoke declared inside a class's
        // `shared { }` block (function.IsStatic) is the canonical G# spelling
        // of a C# `static extern [DllImport]` member. The CLR represents every
        // P/Invoke as a static method, so a `shared`-block extern is precisely
        // the supported shape — it is no longer rejected here.
        if function.ReturnRefKind != RefKind.None {
            diagnostics.ReportDllImportInvalidFunctionShape(
                identifierLocation,
                attributeName,
                function.Name,
                "ref-returning functions are not supported"
            )
        }
        var hasStringSurface = function.Type == TypeSymbol.String
        for parameter in function.Parameters {
            if parameter.Type == TypeSymbol.String {
                hasStringSurface = true
                break
            }
        }
        // ADR-0092 §2/§4 — a `string` return is supported: the emitted outer
        // stub materializes the managed string from the inner P/Invoke's raw
        // native pointer via `Marshal.PtrToStringUTF8`/`PtrToStringUni`. The
        // returned native buffer is treated as non-owning (the native side
        // owns it, e.g. `getenv`), so no free is emitted for the return. An
        // explicit `StringMarshalling` is still required: `hasStringSurface`
        // includes return types, so GS0344 fires for a string-return
        // signature without `Utf8`/`Utf16`.
        // Extract metadata from the attribute arguments.
        let metadata PInvokeMetadata? = if isLibraryImport {
            ExtractLibraryImportMetadata(
                Invariant.Required(
                    libraryImport,
                    "a library import has a resolved LibraryImport attribute",
                    expression: "libraryImport"
                ),
                function,
                hasStringSurface,
                diagnostics
            )
        } else {
            ExtractDllImportMetadata(
                Invariant.Required(
                    dllImport,
                    "a DLL import has a resolved DllImport attribute",
                    expression: "dllImport"
                ),
                syntax,
                function,
                diagnostics
            )
        }
        if metadata != nil {
            function.PInvokeMetadata = metadata
        }
        return true
    }

    internal func ValidatePInvokeSignature(
        function FunctionSymbol,
        blittableDetector BlittableDetector,
        diagnostics DiagnosticBag,
        runtimeMarshallingDisabled bool
    ) {
        let syntax = function.Declaration
        let dllImport = KnownAttributes.FindDllImport(function.Attributes)
        let libraryImport = KnownAttributes.FindLibraryImport(function.Attributes)
        if syntax == nil || (dllImport == nil && libraryImport == nil) {
            return
        }
        let isLibraryImport = libraryImport != nil && dllImport == nil
        let identifierLocation = syntax.Identifier.Location
        let diagnosticCount = diagnostics.Count
        if runtimeMarshallingDisabled {
            ValidateDisabledRuntimeMarshalling(function, syntax, blittableDetector, diagnostics)
            if diagnostics.HasErrorsSince(diagnosticCount) {
                function.PInvokeMetadata = nil
            }
            return
        }
        // ADR-0094 / issue #760: parameter ref-kinds (`ref`/`out`/`in`) are now
        // supported on P/Invoke declarations. The pointee type must be
        // byref-marshalling-compatible (blittable primitive or a blittable
        // struct). Validation runs inside the per-parameter loop below so
        // GS0352 anchors to the offending type clause.
        // Validate parameter types against the supported marshalling table.
        // Use the parameter-syntax type-clause location for diagnostics so
        // squiggles land on the offending type, not the function name.
        let parameterSyntaxes = syntax.Parameters
        for var i = 0; i < function.Parameters.Length; i++ {
            let parameter = function.Parameters[i]
            var typeLocation = identifierLocation
            if i < parameterSyntaxes.Count && parameterSyntaxes[i].Type is {} typeClause {
                typeLocation = typeClause.Location
            }
            if RejectExcludedFrameworkLayout(parameter.Type, typeLocation, diagnostics) ||
                RejectAutoLayout(parameter.Type, typeLocation, diagnostics) {
                continue
            }

            // ADR-0096 / issue #762: extract and validate the optional
            // `@MarshalAs(UnmanagedType.…)` override before the per-shape
            // checks below. The marshal-as metadata never relaxes the
            // shape rules (`ref string` is still rejected by the byref
            // path), it only overrides how a supported parameter type
            // is marshalled at the unmanaged boundary.
            let marshalAttr = KnownAttributes.FindMarshalAs(parameter.Attributes)
            if isLibraryImport && parameter.Type == TypeSymbol.String && marshalAttr != nil {
                diagnostics.ReportMarshalAsRejected(
                    marshalAttr.Syntax.Location,
                    parameter.Name,
                    "@LibraryImport string parameters take their encoding from StringMarshalling"
                )
            }
            // ADR-0094 / issue #760: a ref/out/in parameter passes the
            // declared type by managed pointer; the runtime marshals it as
            // `T*` for the unmanaged callee, so the pointee must be
            // blittable. Struct pointees route through the existing GS0349
            // path; everything else (string / object / nullable / etc.)
            // routes through the new GS0352 diagnostic with a tailored
            // message. ParameterSymbol keeps the pointee type in `Type`
            // (the RefKind on the symbol is what makes the parameter a
            // byref); we re-form the ByRefTypeSymbol here so the rule
            // lives in a single helper.
            if parameter.RefKind != RefKind.None {
                ValidateByRefPInvokeParameter(
                    parameter,
                    ByRefTypeSymbol.Get(parameter.Type),
                    typeLocation,
                    blittableDetector,
                    isLibraryImport,
                    diagnostics
                )
                continue
            }
            // ADR-0095 / issue #761: delegate-typed parameters must carry
            // the `@UnmanagedFunctionPointer` attribute on the delegate
            // declaration. The CLR keeps the delegate alive for the duration
            // of the call, so the caller is responsible for rooting the
            // delegate beyond the call site (typically by keeping the
            // assigned local in scope or in a field). FunctionPointerType
            // parameters are accepted directly — they are raw `IntPtr` /
            // `nint`-sized values in the metadata blob (FNPTR).
            if parameter.Type is DelegateTypeSymbol delegateParam {
                if KnownAttributes.FindUnmanagedFunctionPointer(delegateParam.Attributes) == nil {
                    diagnostics.ReportPInvokeDelegateMissingUnmanagedFunctionPointer(
                        typeLocation,
                        parameter.Name,
                        delegateParam.Name
                    )
                }
                continue
            }
            if parameter.Type is FunctionPointerTypeSymbol {
                continue
            }
            // ADR-0086 §2 / issue #1208: SafeHandle (and derived types such as
            // SafeFileHandle, SafeWaitHandle) marshal as managed handle
            // wrappers — the CLR marshaller performs the handle ref-count /
            // lifetime bookkeeping automatically. Accept them as a by-value
            // parameter; this guard takes precedence over the struct / class
            // and generic unsupported-type rejections below.
            if IsSafeHandleType(parameter.Type) {
                continue
            }
            if !isLibraryImport && IsExplicitlyMarshalledObject(parameter.Type, parameter.MarshalAsMetadata) {
                continue
            }
            // ADR-0093 §3 / §4: struct values and (layout-annotated) class
            // references are validated separately so the binder can issue
            // the tailored GS0349 "not blittable" message rather than the
            // generic GS0323. Pointers to structs (`*S`) likewise route
            // through the blittable check.
            if IsStructMarshallingType(parameter.Type) {
                ValidateAggregate(
                    parameter.Type,
                    isReturn: false,
                    isLibraryImport,
                    disabled: false,
                    HasUnverifiedAggregateOverride(parameter),
                    typeLocation,
                    blittableDetector,
                    diagnostics
                )
                continue
            }
            if IsSupportedMarshallingType(parameter.Type) {
                continue
            }
            diagnostics.ReportPInvokeUnsupportedMarshallingType(typeLocation, parameter.Type?.Name ?? "?")
        }
        if function.Type != TypeSymbol.Void {
            let returnLocation = syntax.Type?.Location ?? identifierLocation
            // ADR-0095 / issue #761: a delegate return is rejected because
            // the v1 runtime cannot synthesize a managed wrapper for an
            // arbitrary native function pointer without knowing its
            // ownership / lifetime contract. The caller should declare the
            // return as `unmanaged[CC] (...) -> R` or `nint` and use
            // `Marshal.GetDelegateForFunctionPointer` manually.
            if RejectExcludedFrameworkLayout(function.Type, returnLocation, diagnostics) ||
                RejectAutoLayout(function.Type, returnLocation, diagnostics) ||
                IsSafeHandleType(function.Type) ||
                (!isLibraryImport && IsExplicitlyMarshalledObject(function.Type, function.ReturnMarshalAsMetadata)) {
                // ADR-0086 §2 / issue #1208: SafeHandle return — the CLR
                // marshaller constructs the managed wrapper and assumes
                // ownership of the native handle. This guard precedes the
                // class-return / unsupported-type rejections so an imported
                // BCL handle type (e.g. SafeFileHandle) is never misclassified.
            } else if function.Type is DelegateTypeSymbol returnDelegate {
                diagnostics.ReportPInvokeDelegateReturnNotSupported(returnLocation, returnDelegate.Name)
            } else if function.Type is FunctionPointerTypeSymbol {
                // FNPTR return is accepted directly.
            } else if IsStructMarshallingType(function.Type) {
                if !function.Type.IsValueType {
                    // ADR-0093 §4 — classes are not supported as P/Invoke
                    // return values; the user must declare a struct or
                    // return `nint` for opaque handles.
                    diagnostics.ReportPInvokeClassReturnNotSupported(returnLocation, function.Type.Name)
                } else {
                    ValidateAggregate(
                        function.Type,
                        isReturn: true,
                        isLibraryImport,
                        disabled: false,
                        function.ReturnMarshalAsMetadata != nil,
                        returnLocation,
                        blittableDetector,
                        diagnostics
                    )
                }
            } else if !IsSupportedMarshallingType(function.Type) {
                diagnostics.ReportPInvokeUnsupportedMarshallingType(returnLocation, function.Type?.Name ?? "?")
            }
        }
        if diagnostics.Count != diagnosticCount {
            function.PInvokeMetadata = nil
        }
    }

    private func ValidateDisabledRuntimeMarshalling(
        function FunctionSymbol,
        syntax FunctionDeclarationSyntax,
        detector BlittableDetector,
        diagnostics DiagnosticBag
    ) {
        if function.PInvokeMetadata is not{} metadata {
            return
        }
        let declarationLocation = syntax.Identifier.Location
        let incompatibleOption = if metadata.SetLastError {
            "SetLastError: true"
        } else if !metadata.PreserveSig {
            "PreserveSig: false"
        } else if function.Attributes.Any(KnownAttributes.IsLcidConversion) {
            "@LCIDConversion"
        } else if function.Parameters.Any((parameter ParameterSymbol) -> parameter.IsVariadic) {
            "a variadic signature"
        } else {
            default(string?)
        }
        if incompatibleOption is {} option {
            diagnostics.ReportDllImportInvalidFunctionShape(
                declarationLocation,
                if metadata.IsLibraryImport { "LibraryImport" } else { "DllImport" },
                function.Name,
                "$option is not permitted with DisableRuntimeMarshalling"
            )
            return
        }
        // Validate the actual inner signature: the managed LibraryImport
        // wrapper converts strings to native pointers without the CLR marshaller.
        for var i = 0; i < function.Parameters.Length; i++ {
            let parameter = function.Parameters[i]
            let location = if i < syntax.Parameters.Count {
                syntax.Parameters[i].Type?.Location ?? declarationLocation
            } else {
                declarationLocation
            }
            if parameter.RefKind != RefKind.None {
                diagnostics.ReportPInvokeNonBlittableByRefPointee(
                    location,
                    parameter.Name,
                    parameter.Type.Name,
                    runtimeMarshallingDisabled: true
                )
            } else {
                ValidateNoConversionPosition(
                    if metadata.UsesGeneratedStringMarshalling(parameter.Type) {
                        TypeSymbol.NInt
                    } else {
                        parameter.Type
                    },
                    parameter.MarshalAsMetadata,
                    KnownAttributes.FindMarshalAs(parameter.Attributes),
                    location,
                    parameter.Name,
                    isReturn: false,
                    metadata.IsLibraryImport,
                    detector,
                    diagnostics
                )
            }
        }
        if function.Type != TypeSymbol.Void {
            ValidateNoConversionPosition(
                if metadata.UsesGeneratedStringMarshalling(function.Type) { TypeSymbol.NInt } else { function.Type },
                function.ReturnMarshalAsMetadata,
                KnownAttributes.FindMarshalAs(function.Attributes),
                syntax.Type?.Location ?? declarationLocation,
                "return value",
                isReturn: true,
                metadata.IsLibraryImport,
                detector,
                diagnostics
            )
        }
    }

    private func ValidateNoConversionPosition(
        type TypeSymbol,
        marshalAs MarshalAsMetadata?,
        attribute BoundAttribute?,
        location TextLocation,
        name string,
        isReturn bool,
        isLibraryImport bool,
        detector BlittableDetector,
        diagnostics DiagnosticBag
    ) {
        if RejectAutoLayout(type, location, diagnostics) {
            return
        }
        if marshalAs is {} descriptor && !MatchesNoConversionScalar(type, descriptor.UnmanagedType) {
            diagnostics.ReportMarshalAsRejected(
                attribute?.Syntax.Location ?? location,
                name,
                "the descriptor requires a conversion, which is not supported with DisableRuntimeMarshalling"
            )
            return
        }
        if RejectExcludedFrameworkLayout(type, location, diagnostics) {
            return
        }
        if type == TypeSymbol.Error ||
            IsSupportedPrimitive(type) ||
            DeclarationBinderHandleQueries.IsEnumLikeType(type) ||
            type is FunctionPointerTypeSymbol or
            MetadataFunctionPointerTypeSymbol ||
            (type is PointerTypeSymbol && IsSupportedMarshallingType(type)) {
            return
        }
        if IsStructMarshallingType(type) {
            if !type.IsValueType && isReturn {
                diagnostics.ReportPInvokeClassReturnNotSupported(location, type.Name)
            } else {
                ValidateAggregate(
                    type,
                    isReturn,
                    isLibraryImport,
                    disabled: true,
                    hasOverride: false,
                    location,
                    detector,
                    diagnostics
                )
            }
            return
        }
        diagnostics.ReportPInvokeUnsupportedMarshallingType(location, type.Name, runtimeMarshallingDisabled: true)
    }

    private func RejectAutoLayout(type TypeSymbol, location TextLocation, diagnostics DiagnosticBag) bool {
        if InteropLayout.FindAutoLayout(type) is not{} autoLayout {
            return false
        }
        diagnostics.ReportPInvokeNonBlittableType(
            location,
            type.Name,
            "'${autoLayout.Name}' has Auto layout; use Sequential or Explicit layout for interop"
        )
        return true
    }

    private func RejectExcludedFrameworkLayout(type TypeSymbol, location TextLocation, diagnostics DiagnosticBag) bool {
        if InteropLayout.FindExcludedFrameworkLayout(type) is {} excluded {
            diagnostics.ReportPInvokeNonBlittableType(
                location,
                type.Name,
                "'${excluded.Name}' does not have a supported interop layout"
            )
            return true
        }
        return false
    }

    private func ValidateAggregate(
        type TypeSymbol,
        isReturn bool,
        isLibraryImport bool,
        disabled bool,
        hasOverride bool,
        location TextLocation,
        detector BlittableDetector,
        diagnostics DiagnosticBag
    ) {
        if disabled && InteropLayout.FindUnsupportedNoConversionLayout(type) is {} unsupported {
            diagnostics.ReportPInvokeNonBlittableType(
                location,
                type.Name,
                "'${unsupported.Name}' has no supported layout with DisableRuntimeMarshalling"
            )
            return
        }
        if (!disabled || type.IsValueType) &&
            !FormattedPInvokeAggregate.IsExcludedFrameworkStruct(type, disabled) &&
            detector.IsBlittable(type) {
            return
        }
        if isLibraryImport {
            diagnostics.ReportPInvokeNonBlittableType(location, type.Name)
            return
        }
        if hasOverride {
            diagnostics.ReportPInvokeNonBlittableType(
                location,
                type.Name,
                "signature-level MarshalAs and direction overrides on formatted aggregates are not supported"
            )
        } else if FormattedPInvokeAggregate(detector, disabled).Check(
            type,
            isReturn,
            out var ignoredField
        ) is {} error {
            diagnostics.ReportPInvokeNonBlittableType(location, type.Name, error)
        } else if ignoredField != nil {
            diagnostics.ReportPInvokeIgnoredFieldMarshalAs(location, type.Name, ignoredField)
        }
    }

    private func HasUnverifiedAggregateOverride(parameter ParameterSymbol) bool {
        let flags = KnownAttributes.GetPseudoAttributeFlags(
            parameter.Attributes,
            AttributeTargetKind.Param,
            PseudoAttributeMetadataKind.Parameter
        )
        return parameter.MarshalAsMetadata != nil ||
            (flags & int32(ParameterAttributes.In | ParameterAttributes.Out)) != 0
    }

    private func MatchesNoConversionScalar(type TypeSymbol, nativeType UnmanagedType) bool {
        let scalar = if ConversionMetadataHelpers.TryGetEnumUnderlyingType(type, out var underlying) {
            underlying
        } else {
            type
        }
        return switch nativeType {
            case UnmanagedType.I1 or UnmanagedType.U1:
            scalar == TypeSymbol.Int8 || scalar == TypeSymbol.UInt8 || scalar == TypeSymbol.Bool
            case UnmanagedType.I2 or UnmanagedType.U2:
            scalar == TypeSymbol.Int16 || scalar == TypeSymbol.UInt16 || scalar == TypeSymbol.Char
            case UnmanagedType.I4 or UnmanagedType.U4 or UnmanagedType.Error:
            scalar == TypeSymbol.Int32 || scalar == TypeSymbol.UInt32
            case UnmanagedType.I8 or UnmanagedType.U8: scalar == TypeSymbol.Int64 || scalar == TypeSymbol.UInt64
            case UnmanagedType.SysInt or UnmanagedType.SysUInt: scalar == TypeSymbol.NInt || scalar == TypeSymbol.NUInt
            case UnmanagedType.R4: scalar == TypeSymbol.Float32
            case UnmanagedType.R8: scalar == TypeSymbol.Float64
            default: false
        }
    }

    /// Returns `true` when [`type`](paramref) is in the v1
    /// supported P/Invoke marshalling set (ADR-0086 §2).
    /// @param type The bound parameter or return type.
    /// @returns `true` when supported.
    internal func IsSupportedMarshallingType(type TypeSymbol?) bool {
        if type == nil || type == TypeSymbol.Error {
            // Already reported as a separate diagnostic; don't double-fire.
            return true
        }
        if IsSupportedPrimitive(type) || DeclarationBinderHandleQueries.IsEnumLikeType(type) {
            return true
        }
        if type == TypeSymbol.String {
            return true
        }
        if IsSafeHandleType(type) {
            return true
        }
        if type is ByRefTypeSymbol byRef {
            // ADR-0094 / issue #760: byref pointees must be blittable. The
            // call site (PInvokeBinder loop) already routes byref parameters
            // through ValidateByRefPInvokeParameter for a tailored
            // diagnostic; this fallback applies when classification is
            // requested from an ad hoc context. Restrict to the strict
            // blittable-primitive set so `ref bool` / `ref char` do not
            // sneak through.
            return IsBlittablePrimitive(byRef.PointeeType) ||
                DeclarationBinderHandleQueries.IsEnumLikeType(byRef.PointeeType) ||
                (
                    IsStructMarshallingType(byRef.PointeeType) &&
                        byRef.PointeeType.IsValueType &&
                        BlittableDetector().IsBlittable(byRef.PointeeType)
                )
        }
        // ADR-0122 / issue #1014: an unmanaged raw pointer `*T` (CLR
        // ELEMENT_TYPE_PTR) marshals as a native pointer when its pointee is a
        // blittable primitive (or another pointer). This is the plain-`*T`
        // P/Invoke parameter path (e.g. `void* pBuffer`, `int* pRead`).
        // ADR-0122 §3 / issue #1033: a true `*void` (C# `void*`, the canonical
        // Win32 opaque-buffer parameter) likewise marshals as a native pointer.
        if type is PointerTypeSymbol pointer {
            // ADR-0122 §4 / issue #1034: a pointer to a blittable user/value
            // struct (`*Point`) marshals as a native pointer (ELEMENT_TYPE_PTR
            // over the struct's TypeDef/TypeRef). Pointee legality is already
            // gated at type-binding time (GS0398), so any surviving struct
            // pointee here is a legal blittable value struct.
            return TypeSymbol.IsVoidPointer(type) ||
                IsSupportedPrimitive(pointer.PointeeType) ||
                pointer.PointeeType is PointerTypeSymbol ||
                BlittableDetector.IsBlittableValueStructPointee(pointer.PointeeType)
        }
        if IsStructMarshallingType(type) {
            return BlittableDetector().IsBlittable(type)
        }
        if type is SliceTypeSymbol slice {
            return IsSupportedPrimitive(slice.ElementType)
        }
        if type is ArrayTypeSymbol array {
            return IsSupportedPrimitive(array.ElementType)
        }
        if type is RectangularArrayTypeSymbol rectangular {
            return IsSupportedPrimitive(rectangular.ElementType)
        }
        return false
    }

    private func IsSupportedPrimitive(type TypeSymbol) bool {
        return type == TypeSymbol.Bool ||
            type == TypeSymbol.Char ||
            type == TypeSymbol.Int8 ||
            type == TypeSymbol.UInt8 ||
            type == TypeSymbol.Int16 ||
            type == TypeSymbol.UInt16 ||
            type == TypeSymbol.Int32 ||
            type == TypeSymbol.UInt32 ||
            type == TypeSymbol.Int64 ||
            type == TypeSymbol.UInt64 ||
            type == TypeSymbol.NInt ||
            type == TypeSymbol.NUInt ||
            type == TypeSymbol.Float32 ||
            type == TypeSymbol.Float64
    }

    /// ADR-0094 / issue #760: the strict blittable-primitive set permitted
    /// as a byref pointee on a P/Invoke parameter. Excludes `bool`
    /// and `char` because their unmanaged representation depends on
    /// the surrounding `CharSet` / `MarshalAs` annotation, which
    /// v1 does not surface for byref slots — accepting them silently would
    /// produce inconsistent bit-widths across platforms.
    private func IsBlittablePrimitive(type TypeSymbol) bool {
        return type == TypeSymbol.Int8 ||
            type == TypeSymbol.UInt8 ||
            type == TypeSymbol.Int16 ||
            type == TypeSymbol.UInt16 ||
            type == TypeSymbol.Int32 ||
            type == TypeSymbol.UInt32 ||
            type == TypeSymbol.Int64 ||
            type == TypeSymbol.UInt64 ||
            type == TypeSymbol.NInt ||
            type == TypeSymbol.NUInt ||
            type == TypeSymbol.Float32 ||
            type == TypeSymbol.Float64
    }

    /// ADR-0094 / issue #760: validates a single P/Invoke parameter whose
    /// ref-kind is `ref`, `out`, or `in`. The pointee type
    /// must be one of:
    /// - A blittable primitive (`int8…int64`, `uint8…uint64`, `nint`, `nuint`, `float32`, `float64`).
    /// - A user struct whose blittability is established by (cref:BlittableDetector) (issued GS0349
    /// otherwise).
    /// A `bool` pointee is also accepted when an explicit
    /// `@MarshalAs(UnmanagedType.Bool|I1|U1)` defines its native width.
    /// Every other pointee — including an unannotated `bool`,
    /// `char`, `string`, `object`, `decimal`, slices,
    /// sequences, and nullable types — is rejected with the new GS0352
    /// diagnostic. `ref string` is the
    /// canonical user mistake the diagnostic message coaches against
    /// (recommend an explicit `nint` + Marshal.PtrToStringUTF8 round
    /// trip instead).
    private func ValidateByRefPInvokeParameter(
        parameter ParameterSymbol,
        byRef ByRefTypeSymbol,
        typeLocation TextLocation,
        blittableDetector BlittableDetector,
        isLibraryImport bool,
        diagnostics DiagnosticBag
    ) {
        let pointee TypeSymbol? = byRef.PointeeType
        if pointee == nil || pointee == TypeSymbol.Error {
            return
        }
        if IsBlittablePrimitive(pointee) || DeclarationBinderHandleQueries.IsEnumLikeType(pointee) {
            return
        }
        // Issue #2554: bool itself is deliberately still non-blittable. An
        // explicit descriptor makes the runtime marshal through a temporary
        // of the requested ABI width, so ref/out/in bool is safe only for the
        // three scalar forms supported by the CLR marshaller.
        if pointee == TypeSymbol.Bool &&
            (parameter.MarshalAsMetadata?.UnmanagedType is UnmanagedType.Bool or UnmanagedType.I1 or UnmanagedType.U1) {
            return
        }
        if IsStructMarshallingType(pointee) && pointee.IsValueType {
            ValidateAggregate(
                pointee,
                isReturn: false,
                isLibraryImport,
                disabled: false,
                HasUnverifiedAggregateOverride(parameter),
                typeLocation,
                blittableDetector,
                diagnostics
            )
            return
        }
        diagnostics.ReportPInvokeNonBlittableByRefPointee(typeLocation, parameter.Name, pointee.Name)
    }

    /// Recognizes source aggregates and imported value structs before the shared blittability check.
    /// @param type The signature type.
    /// @returns Whether the type uses aggregate marshalling.
    internal func IsStructMarshallingType(type TypeSymbol) bool {
        // CLR aggregate marshalling does not support generic types, even when their fields are blittable.
        if BindingAuxHandleQueries.IsGenericType(type) || !type.ConstructedTypeArguments.IsDefaultOrEmpty {
            return false
        }
        if type is StructSymbol source {
            return source.TypeParameters.IsDefaultOrEmpty &&
                source.TypeArguments.IsDefaultOrEmpty &&
                StructSymbol.CollectEnclosingTypeParameters(source).IsDefaultOrEmpty
        }
        return BlittableDetector.IsValueStruct(type)
    }

    private func IsExplicitlyMarshalledObject(type TypeSymbol, descriptor MarshalAsMetadata?) bool ->
    type.StripTopLevelReferenceNullability() == TypeSymbol.Object &&
        descriptor?.UnmanagedType is UnmanagedType.Interface or
        UnmanagedType.IUnknown or
        UnmanagedType.IDispatch or
        UnmanagedType.CustomMarshaler

    /// ADR-0086 §2 / issue #1208: returns `true` when
    /// [`type`](paramref) is
    /// `System.Runtime.InteropServices.SafeHandle` or any type deriving
    /// from it (e.g. `Microsoft.Win32.SafeHandles.SafeFileHandle`,
    /// `Microsoft.Win32.SafeHandles.SafeWaitHandle`). `SafeHandle` is
    /// a managed reference type that the CLR marshaller special-cases for
    /// P/Invoke: it performs the handle ref-count / lifetime management
    /// automatically and accepts the type as both a parameter and a return
    /// value. `SafeHandle` is neither blittable nor a pointer, so it must
    /// bypass the struct / pointer marshalling checks. Detection walks the CLR
    /// base-type chain on the symbol's (cref:TypeSymbol.ClrType) and
    /// compares the full name, so it works for imported BCL handle types loaded
    /// through a `MetadataLoadContext`. A (cref:NullableTypeSymbol)
    /// wrapper is unwrapped first so `SafeFileHandle?` is still recognised.
    /// Only `SafeHandle` and its subclasses are accepted — arbitrary
    /// reference types are not broadened in.
    /// @param type The bound parameter or return type.
    /// @returns `true` when the type is or derives from `SafeHandle`.
    internal func IsSafeHandleType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        let unwrapped = if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            nullableUnderlying
        } else {
            type
        }
        return BindingAuxHandleQueries.IsSafeHandleType(unwrapped)
    }

    private func ExtractDllImportMetadata(
        attribute BoundAttribute,
        syntax FunctionDeclarationSyntax,
        function FunctionSymbol,
        diagnostics DiagnosticBag
    ) PInvokeMetadata? {
        // 1) Required positional library name.
        var libraryName string? = nil
        if attribute.GetConstructorArgument(0, "dllName")?.Value is string s && !string.IsNullOrEmpty(s) {
            libraryName = s
        }
        if libraryName == nil {
            diagnostics.ReportDllImportMissingLibraryName(attribute.Syntax.Location)
            // Continue extraction so we can still surface other errors,
            // but return null so the symbol is not flagged as a valid P/Invoke.
            return nil
        }
        // 2) Named arguments.
        var entryPoint = function.Name
        var charSet = CharSet.Ansi
        var setLastError = false
        var callingConvention = CallingConvention.Winapi
        var exactSpelling bool? = nil
        var preserveSig = true
        var bestFitMapping bool? = nil
        var throwOnUnmappableChar bool? = nil
        for named in attribute.NamedArguments {
            let argSyntax = FindNamedArgSyntax(attribute.Syntax, named.Name) ?? attribute.Syntax
            switch named.Name {
                case "EntryPoint" {
                    if named.Value is string entryString && !string.IsNullOrEmpty(entryString) {
                        entryPoint = entryString
                    } else {
                        diagnostics.ReportDllImportInvalidEntryPoint(argSyntax.Location)
                    }
                }
                case "CharSet" {
                    if named.Value is {} value && KnownAttributes.TryConvertAttributeEnum[CharSet](value, out var cs) {
                        charSet = cs
                    } else {
                        diagnostics.ReportDllImportInvalidCharSet(
                            argSyntax.Location,
                            named.Value?.ToString() ?? "<null>"
                        )
                    }
                }
                case "SetLastError" {
                    if named.Value is bool sle {
                        setLastError = sle
                    }
                }
                case "CallingConvention" {
                    if named.Value is {} callingConventionValue &&
                        KnownAttributes.TryConvertAttributeEnum[CallingConvention](callingConventionValue, out var cc) {
                        callingConvention = cc
                    } else {
                        diagnostics.ReportDllImportInvalidCallingConvention(
                            argSyntax.Location,
                            named.Value?.ToString() ?? "<null>"
                        )
                    }
                }
                case "ExactSpelling" {
                    if named.Value is bool es {
                        exactSpelling = es
                    }
                }
                case "PreserveSig" {
                    if named.Value is bool ps {
                        preserveSig = ps
                    }
                }
                case "BestFitMapping" {
                    if named.Value is bool bfm {
                        bestFitMapping = bfm
                    }
                }
                case "ThrowOnUnmappableChar" {
                    if named.Value is bool tum {
                        throwOnUnmappableChar = tum
                    }
                }
                default { }
            }
        }
        // ExactSpelling default follows the CLR rule: Auto => true, else false.
        let resolvedExactSpelling = exactSpelling ?? (charSet == CharSet.Auto)
        return PInvokeMetadata(
            libraryName,
            entryPoint,
            charSet,
            setLastError,
            callingConvention,
            resolvedExactSpelling,
            preserveSig,
            bestFitMapping,
            throwOnUnmappableChar
        )
    }

    /// Extracts the resolved metadata for an `@LibraryImport` attribute
    /// (ADR-0092 / issue #758). `@LibraryImport` exposes a deliberately
    /// smaller surface than `@DllImport`: only `LibraryName`
    /// (positional), `EntryPoint`, `SetLastError`,
    /// `StringMarshalling`, and `StringMarshallingCustomType`.
    /// The remaining knobs (CharSet, CallingConvention, PreserveSig,
    /// BestFitMapping, ThrowOnUnmappableChar) are not part of the attribute
    /// — calling-convention overrides live on a separate
    /// `@UnmanagedCallConv` attribute, which v1 does not support.
    private func ExtractLibraryImportMetadata(
        attribute BoundAttribute,
        function FunctionSymbol,
        hasStringSurface bool,
        diagnostics DiagnosticBag
    ) PInvokeMetadata? {
        // 1) Required positional library name.
        var libraryName string? = nil
        if attribute.GetConstructorArgument(0, "libraryName")?.Value is string s && !string.IsNullOrEmpty(s) {
            libraryName = s
        }
        if libraryName == nil {
            diagnostics.ReportDllImportMissingLibraryName(attribute.Syntax.Location)
            return nil
        }
        // 2) Named arguments. Defaults match LibraryImportAttribute itself:
        //    EntryPoint defaults to the function name, StringMarshalling
        //    defaults to Custom (which fails GS0344 for string-bearing
        //    signatures because no explicit encoding was given).
        var entryPoint = function.Name
        var setLastError = false
        var stringMarshalling = StringMarshalling.Custom
        for named in attribute.NamedArguments {
            let argSyntax = FindNamedArgSyntax(attribute.Syntax, named.Name) ?? attribute.Syntax
            switch named.Name {
                case "EntryPoint" {
                    if named.Value is string entryString && !string.IsNullOrEmpty(entryString) {
                        entryPoint = entryString
                    } else {
                        diagnostics.ReportDllImportInvalidEntryPoint(argSyntax.Location)
                    }
                }
                case "SetLastError" {
                    if named.Value is bool sle {
                        setLastError = sle
                    }
                }
                case "StringMarshalling" {
                    if named.Value is {} value &&
                        KnownAttributes.TryConvertAttributeEnum[StringMarshalling](value, out var sm) {
                        stringMarshalling = sm
                    } else {
                        diagnostics.ReportLibraryImportInvalidStringMarshalling(
                            argSyntax.Location,
                            named.Value?.ToString() ?? "<null>"
                        )
                    }
                }
                case "StringMarshallingCustomType" { }
                default { }
            }
        }
        // ADR-0092 §3 — a string-bearing signature requires an explicit
        // StringMarshalling value of Utf8 or Utf16. Custom is reserved for
        // a future ADR; Custom + a string parameter is an error today.
        if hasStringSurface &&
            stringMarshalling != StringMarshalling.Utf8 &&
            stringMarshalling != StringMarshalling.Utf16 {
            diagnostics.ReportLibraryImportRequiresStringMarshalling(
                Invariant
                    .Required(
                        function.Declaration,
                        "a LibraryImport function must retain its declaration",
                        expression: "function.Declaration"
                    )
                    .Identifier
                    .Location,
                function.Name
            )
        }
        return PInvokeMetadata(
            libraryName,
            entryPoint,
            CharSet.None,
            setLastError,
            CallingConvention.Winapi,
            exactSpelling: true,
            preserveSig: true,
            bestFitMapping: nil,
            throwOnUnmappableChar: nil,
            isLibraryImport: true,
            stringMarshalling: stringMarshalling
        )
    }

    private func FindNamedArgSyntax(annotation AnnotationSyntax?, name string?) SyntaxNode? {
        if annotation?.Arguments == nil {
            return nil
        }
        for arg in annotation.Arguments {
            if arg is NamedArgumentExpressionSyntax named && named.NameToken.ValueText == name {
                return named
            }
        }
        return nil
    }

    internal func ValidateParameterDirection(parameter ParameterSymbol, diagnostics DiagnosticBag) {
        for attribute in parameter.Attributes {
            let type = attribute.AttributeType
            let fullName = if type is StructSymbol source && source.ContainingType == nil {
                source.PackageName + "." + source.Name
            } else {
                MetadataTypeSymbolQueries.GetFullNameOrName(type)
            }
            if fullName == "System.Runtime.CompilerServices.RequiresLocationAttribute" ||
                fullName == "System.Runtime.CompilerServices.IsReadOnlyAttribute" ||
                fullName == "System.Runtime.CompilerServices.ScopedRefAttribute" {
                diagnostics.ReportReservedParameterAttribute(attribute.Syntax.Location, fullName)
            }
        }
        let directionFlags = KnownAttributes.GetPseudoAttributeFlags(
            parameter.Attributes,
            AttributeTargetKind.Param,
            PseudoAttributeMetadataKind.Parameter
        )
        let conflict = if parameter.RefKind == RefKind.Out {
            int32(ParameterAttributes.In)
        } else if parameter.RefKind == RefKind.In ||
            (parameter.RefKind == RefKind.Ref && (directionFlags & int32(ParameterAttributes.In)) == 0) {
            int32(ParameterAttributes.Out)
        } else {
            0
        }
        if conflict == 0 {
            return
        }
        for attribute in parameter.Attributes {
            let flags = KnownAttributes.GetPseudoAttributeFlags(
                ImmutableArray.Create(attribute),
                AttributeTargetKind.Param,
                PseudoAttributeMetadataKind.Parameter
            )
            if (flags & conflict) != 0 {
                diagnostics.ReportConflictingParameterDirection(
                    attribute.Syntax.Location,
                    if parameter.RefKind == RefKind.Out {
                        "out"
                    } else if parameter.RefKind == RefKind.In {
                        "in"
                    } else {
                        "ref without @In"
                    },
                    if parameter.RefKind == RefKind.Out { "In" } else { "Out" }
                )
            }
        }
    }

    internal func BindParameterMarshalAs(parameter ParameterSymbol, diagnostics DiagnosticBag) {
        let attr = KnownAttributes.FindMarshalAs(parameter.Attributes)
        if attr != nil {
            let metadata = BindMarshalAsMetadata(
                attr,
                parameter.Type,
                parameter.Name,
                attr.Syntax.Location,
                false,
                false,
                diagnostics
            )
            if metadata != nil {
                parameter.SetMarshalAsMetadata(metadata)
            }
        }
    }

    internal func BindFunctionReturnMarshalAs(function FunctionSymbol, diagnostics DiagnosticBag) {
        let attr = KnownAttributes.FindMarshalAs(function.Attributes)
        if attr != nil && attr.Target == AttributeTargetKind.Return {
            let isLibraryImport = KnownAttributes.FindLibraryImport(function.Attributes) != nil
            function.ReturnMarshalAsMetadata = BindMarshalAsMetadata(
                attr,
                function.Type,
                "return",
                attr.Syntax.Location,
                isLibraryImport,
                false,
                diagnostics
            )
        }
    }

    internal func BindMarshalAsMetadata(
        attr BoundAttribute,
        effectiveType TypeSymbol?,
        positionName string,
        annotationLocation TextLocation,
        isLibraryImport bool,
        isField bool,
        diagnostics DiagnosticBag
    ) MarshalAsMetadata? {
        // ADR-0096 §3 — @MarshalAs on a string parameter under
        // @LibraryImport collides with the function-wide
        // StringMarshalling knob, which is the canonical per-call lever.
        // Reject with GS0360 rather than silently honour one or the other.
        if isLibraryImport && effectiveType?.StripTopLevelReferenceNullability() == TypeSymbol.String {
            diagnostics.ReportMarshalAsRejected(
                annotationLocation,
                positionName,
                "@LibraryImport string parameters and returns take their encoding from the function-wide StringMarshalling knob; use @LibraryImport(StringMarshalling: StringMarshalling.Utf8) (or Utf16) instead"
            )
            return nil
        }
        // 1) Required positional UnmanagedType.
        var unmanagedType UnmanagedType
        let unmanagedTypeArgument = attr.GetConstructorArgument(0, "unmanagedType")
        if unmanagedTypeArgument?.Value is not{} positionalValue ||
            !KnownAttributes.TryConvertAttributeEnum[UnmanagedType](positionalValue, out unmanagedType) {
            diagnostics.ReportMarshalAsUnsupportedUnmanagedType(
                annotationLocation,
                unmanagedTypeArgument?.Value?.ToString() ?? "<missing>"
            )
            return nil
        }
        if !Enum.IsDefined(typeof(UnmanagedType), unmanagedType) {
            diagnostics.ReportMarshalAsUnsupportedUnmanagedType(annotationLocation, unmanagedType.ToString())
            return nil
        }
        if !isField && (unmanagedType is UnmanagedType.ByValArray or UnmanagedType.ByValTStr) {
            diagnostics.ReportMarshalAsRejected(
                annotationLocation,
                positionName,
                "ByValArray and ByValTStr are valid only on fields"
            )
            return nil
        }
        // 2) Named arguments.
        var arraySubType UnmanagedType? = nil
        var safeArraySubType VarEnum? = nil
        var sizeConst int32? = nil
        var sizeParamIndex int32? = nil
        var marshalType string? = nil
        var marshalTypeRef object? = nil
        var invalidArgument string? = nil
        for named in attr.NamedArguments {
            switch named.Name {
                case "ArraySubType" {
                    if named.Value is {} arraySubTypeValue &&
                        KnownAttributes.TryConvertAttributeEnum[UnmanagedType](arraySubTypeValue, out var ast) {
                        if int32(ast) >= 0 && int32(ast) <= 255 {
                            arraySubType = ast
                        } else if unmanagedType is UnmanagedType.LPArray or UnmanagedType.ByValArray {
                            invalidArgument = named.Name
                        }
                    } else if unmanagedType is UnmanagedType.LPArray or UnmanagedType.ByValArray {
                        invalidArgument = named.Name
                    }
                }
                case "SafeArraySubType" {
                    if named.Value is {} safeArraySubTypeValue &&
                        KnownAttributes.TryConvertAttributeEnum[VarEnum](safeArraySubTypeValue, out var sast) {
                        if int32(sast) >= 0 && int32(sast) <= 0x1fffffff {
                            safeArraySubType = sast
                        } else if unmanagedType == UnmanagedType.SafeArray {
                            invalidArgument = named.Name
                        }
                    } else if unmanagedType == UnmanagedType.SafeArray {
                        invalidArgument = named.Name
                    }
                }
                case "SizeConst" {
                    if TryReadInt32(named.Value, out var sc) && sc >= 0 && sc <= 0x1fffffff {
                        sizeConst = sc
                    } else if unmanagedType is UnmanagedType.LPArray or
                        UnmanagedType.ByValArray or
                        UnmanagedType.ByValTStr {
                        invalidArgument = named.Name
                    }
                }
                case "SizeParamIndex" {
                    if TryReadInt32(named.Value, out var spi) && spi >= 0 && spi <= 0x1fffffff {
                        sizeParamIndex = spi
                    } else if unmanagedType == UnmanagedType.LPArray {
                        invalidArgument = named.Name
                    }
                }
                case "MarshalType" {
                    marshalType = named.Value as string
                }
                case "MarshalTypeRef" {
                    marshalTypeRef = named.Value
                }
                case "IidParameterIndex" {
                    if !(TryReadInt32(named.Value, out var iid) && iid >= 0 && iid <= 0x1fffffff) &&
                        (
                            unmanagedType is UnmanagedType.Interface or
                                UnmanagedType.IUnknown or
                                UnmanagedType.IDispatch
                        ) {
                        invalidArgument = named.Name
                    }
                }
                default { }
            }
        }
        if invalidArgument != nil {
            diagnostics.ReportMarshalAsRejected(
                annotationLocation,
                positionName,
                "invalid " + invalidArgument + " value"
            )
            return nil
        }
        // 3) Per-UnmanagedType compatibility check against the
        // parameter's G# type. The byref case is handled by stripping
        // the ref-kind: a `@MarshalAs(...)` on `ref int32` validates
        // against `int32` (the pointee), since the marshalling rule
        // applies to the pointed-at unmanaged form.
        let marshalTypeSymbol = effectiveType?.StripTopLevelReferenceNullability()
        if !(isField && marshalTypeSymbol is TypeParameterSymbol) &&
            !IsCompatibleMarshalAs(unmanagedType, marshalTypeSymbol) {
            diagnostics.ReportMarshalAsIncompatibleType(
                annotationLocation,
                positionName,
                effectiveType?.Name ?? "?",
                unmanagedType.ToString()
            )
            return nil
        }
        // 4) Required-knob checks for the size-bearing forms.
        if unmanagedType == UnmanagedType.ByValTStr && !(sizeConst != nil) {
            diagnostics.ReportMarshalAsMissingRequiredArgument(
                annotationLocation,
                positionName,
                unmanagedType.ToString(),
                "SizeConst"
            )
            return nil
        }
        if unmanagedType == UnmanagedType.CustomMarshaler && marshalType == nil && marshalTypeRef == nil {
            diagnostics.ReportMarshalAsMissingRequiredArgument(
                annotationLocation,
                positionName,
                unmanagedType.ToString(),
                "MarshalType or MarshalTypeRef"
            )
            return nil
        }
        return MarshalAsMetadata(unmanagedType, arraySubType, safeArraySubType, sizeConst, sizeParamIndex)
    }

    /// ADR-0096 / issue #762: the per-UnmanagedType compatibility
    /// table. Returns `true` when [`unmanagedType`](paramref)
    /// is a valid override for a parameter of [`paramType`](paramref).
    /// The rules are deliberately strict so misuse surfaces at compile
    /// time rather than at runtime through a `TypeLoadException`
    /// or a silently corrupted blob.
    private func IsCompatibleMarshalAs(unmanagedType UnmanagedType, paramType TypeSymbol?) bool {
        if paramType == nil || paramType == TypeSymbol.Error {
            return true // already reported as a separate diagnostic
        }
        if paramType == TypeSymbol.String {
            return unmanagedType == UnmanagedType.CustomMarshaler || IsStringOnlyMarshalAs(unmanagedType)
        }
        // Issue #6639: a string-only form on any other type is the inverse
        // mismatch, which the runtime rejects at call time.
        if IsStringOnlyMarshalAs(unmanagedType) {
            return false
        }
        switch unmanagedType {
            case UnmanagedType.Bool, UnmanagedType.VariantBool {
                return paramType == TypeSymbol.Bool
            }
            case UnmanagedType.I1,
            UnmanagedType.U1,
            UnmanagedType.I2,
            UnmanagedType.U2,
            UnmanagedType.I4,
            UnmanagedType.U4,
            UnmanagedType.I8,
            UnmanagedType
                .U8 {
                // Accepted on bool (the canonical "C function takes int
                // but G# parameter is bool" case) and on any integer
                // primitive. Width mismatches are the user's
                // responsibility — the runtime will reinterpret.
                return paramType == TypeSymbol.Bool ||
                    IsIntegerOrNativeInteger(paramType) ||
                    DeclarationBinderHandleQueries.IsEnumLikeType(paramType) ||
                    paramType == TypeSymbol.Char
            }
            case UnmanagedType.SysInt, UnmanagedType.SysUInt {
                return IsIntegerOrNativeInteger(paramType)
            }
            case UnmanagedType.Struct {
                return IsStructMarshallingType(paramType)
            }
            case UnmanagedType.LPArray, UnmanagedType.SafeArray, UnmanagedType.ByValArray {
                return paramType is SliceTypeSymbol or ArrayTypeSymbol or RectangularArrayTypeSymbol
            }
            default {
                return paramType != TypeSymbol.Void
            }
        }
    }

    /// The native types that marshal only a managed `string`.
    private func IsStringOnlyMarshalAs(unmanagedType UnmanagedType) bool {
        switch unmanagedType {
            case UnmanagedType.LPStr,
            UnmanagedType.LPWStr,
            UnmanagedType.LPTStr,
            UnmanagedType.LPUTF8Str,
            UnmanagedType.BStr,
            UnmanagedType.ByValTStr {
                return true
            }
            default {
                // Legacy string descriptors, matched without referencing obsolete enum members.
                return unmanagedType.ToString() is "AnsiBStr" or "TBStr" or "VBByRefStr"
            }
        }
    }

    private func IsIntegerOrNativeInteger(t TypeSymbol) bool {
        return t == TypeSymbol.Int8 ||
            t == TypeSymbol.UInt8 ||
            t == TypeSymbol.Int16 ||
            t == TypeSymbol.UInt16 ||
            t == TypeSymbol.Int32 ||
            t == TypeSymbol.UInt32 ||
            t == TypeSymbol.Int64 ||
            t == TypeSymbol.UInt64 ||
            t == TypeSymbol.NInt ||
            t == TypeSymbol.NUInt
    }

    private func TryReadInt32(value object?, out result int32) bool {
        result = 0
        if value is int32 i {
            result = i
            return true
        }
        try {
            result = Convert.ToInt32(value)
            return true
        } catch (Exception) {
            return false
        }
    }

    /// Issue #4370: reports GS0326 when an INSTANCE method of a class or
    /// struct carries `@DllImport` or `@LibraryImport`. The CLR
    /// represents every P/Invoke as a static method (C# requires
    /// `static` too), so the G# spelling is a member of the type's
    /// `shared { }` block.
    /// @param method The instance method, with its attributes bound.
    /// @param syntax The originating function declaration.
    /// @param diagnostics The diagnostics bag for this binder.
    /// @returns `true` when the method carries a P/Invoke attribute (and was reported).
    internal func ReportPInvokeOnInstanceMethod(
        method FunctionSymbol,
        syntax FunctionDeclarationSyntax,
        diagnostics DiagnosticBag
    ) bool {
        let isDllImport = KnownAttributes.FindDllImport(method.Attributes) != nil
        if !isDllImport && KnownAttributes.FindLibraryImport(method.Attributes) == nil {
            return false
        }
        diagnostics.ReportDllImportInvalidFunctionShape(
            syntax.Identifier.Location,
            if isDllImport { "DllImport" } else { "LibraryImport" },
            method.Name,
            "instance methods are not supported; P/Invoke methods are static, so declare it inside the type's 'shared { }' block"
        )
        return true
    }

    /// Issue #4370: reports GS0326 when a `shared`-block P/Invoke
    /// ([`function`](paramref), already confirmed a P/Invoke) belongs to
    /// a generic type or a type nested in one. The CLR refuses to load a
    /// P/Invoke method whose declaring type is generic (csc reports CS7042
    /// for the same shape), so this is a compile-time error rather than a
    /// TypeLoadException at first call.
    /// @param function The `shared`-block P/Invoke method.
    /// @param owner The declaring class or struct.
    /// @param syntax The originating function declaration.
    /// @param diagnostics The diagnostics bag for this binder.
    internal func ReportPInvokeInGenericType(
        function FunctionSymbol,
        owner StructSymbol,
        syntax FunctionDeclarationSyntax,
        diagnostics DiagnosticBag
    ) {
        if owner.TypeParameters.IsDefaultOrEmpty &&
            StructSymbol.CollectEnclosingTypeParameters(owner).IsDefaultOrEmpty {
            return
        }
        diagnostics.ReportDllImportInvalidFunctionShape(
            syntax.Identifier.Location,
            if KnownAttributes.FindDllImport(function.Attributes) != nil { "DllImport" } else { "LibraryImport" },
            function.Name,
            "members of generic types are not supported"
        )
    }
}
