// <copyright file="FunctionPointerTypeSymbol.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Binding
import System
import System.Collections.Concurrent
import System.Collections.Immutable
import System.Runtime.InteropServices
import System.Text

/// Represents a raw, unmanaged function-pointer type clause
/// (ADR-0095 / issue #761) — the G# spelling
/// `unmanaged[CC] (T1, T2, ...) -> R`. Encoded as CLR
/// `ELEMENT_TYPE_FNPTR` in metadata; the runtime representation is an
/// address-sized integer (interconvertible with (cref:System.IntPtr)
/// / `nint`).
/// @remarks Instances are interned by structural identity (calling convention,
/// parameter types, return type) so two textually identical type clauses
/// share the same symbol — matching (cref:FunctionTypeSymbol)'s
/// caching policy.
class FunctionPointerTypeSymbol : TypeSymbol {
    private convenience init(
        name string,
        isManaged bool,
        callingConvention CallingConvention,
        parameterTypes ImmutableArray[TypeSymbol],
        returnType TypeSymbol,
        ownerImageSet ReferenceImageSet? = nil,
        isBuiltInOnly bool = false
    ) {
        init(
            name,
            isManaged,
            callingConvention,
            parameterTypes,
            returnType,
            false,
            ImmutableArray[string].Empty,
            ImmutableArray[Type].Empty,
            ownerImageSet,
            isBuiltInOnly
        )
    }

    private init(
        name string,
        isManaged bool,
        callingConvention CallingConvention,
        parameterTypes ImmutableArray[TypeSymbol],
        returnType TypeSymbol,
        isUnmanagedExtended bool,
        unmanagedConventions ImmutableArray[string],
        unmanagedConventionClrTypes ImmutableArray[Type],
        ownerImageSet ReferenceImageSet? = nil,
        isBuiltInOnly bool = false,
        refKindBase FunctionPointerTypeSymbol? = nil,
        parameterRefKinds ImmutableArray[RefKind] = default(ImmutableArray[RefKind]),
        returnRefKind RefKind = RefKind.None,
        unsupportedModifierKey string? = nil
    ) : base(name, typeof(nint), ownerImageSet, isBuiltInOnly, false) {
        IsManaged = isManaged
        CallingConvention = callingConvention
        ParameterTypes = parameterTypes
        ReturnType = returnType
        IsUnmanagedExtended = isUnmanagedExtended
        UnmanagedConventions = unmanagedConventions
        UnmanagedConventionClrTypes = unmanagedConventionClrTypes
        this.refKindBase = refKindBase
        this.parameterRefKinds = parameterRefKinds
        this.returnRefKind = returnRefKind
        UnsupportedModifierKey = unsupportedModifierKey
    }

    private let refKindBase FunctionPointerTypeSymbol?
    private let parameterRefKinds ImmutableArray[RefKind]
    private let returnRefKind RefKind
    internal prop UnsupportedModifierKey string? {
        get;
    }
    internal prop HasUnsupportedModifiers bool -> UnsupportedModifierKey != nil

    internal func GetParameterRefKind(index int32) RefKind {
        return if !parameterRefKinds.IsDefault {
            parameterRefKinds[index]
        } else if ParameterTypes[index] is ByRefTypeSymbol {
            RefKind.Ref
        } else {
            RefKind.None
        }
    }

    internal func GetParameters() ImmutableArray[ParameterSymbol] {
        let parameters = ImmutableArray.CreateBuilder[ParameterSymbol](ParameterTypes.Length)
        for var i = 0; i < ParameterTypes.Length; i++ {
            let type = ParameterTypes[i]
            let pointee = if type is ByRefTypeSymbol byRef {
                byRef.PointeeType
            } else {
                type
            }
            parameters.Add(ParameterSymbol("arg${i + 1}", pointee, refKind: GetParameterRefKind(i)))
        }
        return parameters.MoveToImmutable()
    }

    internal prop ReturnRefKind RefKind -> if refKindBase != nil {
        returnRefKind
    } else if ReturnType is ByRefTypeSymbol {
        RefKind.Ref
    } else {
        RefKind.None
    }

    internal func WithRefKinds(
        kinds ImmutableArray[RefKind],
        resultKind RefKind,
        unsupportedModifierKey string? = nil
    ) FunctionPointerTypeSymbol {
        let basis = refKindBase ?? this
        let suffix = StringBuilder()
        FunctionTypeSymbol.AppendIdentityKey(suffix, basis)
        suffix.Append('|')
        var different = resultKind != basis.ReturnRefKind
        suffix.Append(int32(resultKind)).Append(':')
        for var i = 0; i < kinds.Length; i++ {
            different |= kinds[i] != basis.GetParameterRefKind(i)
            suffix.Append(int32(kinds[i])).Append(',')
        }
        if !different && unsupportedModifierKey == nil {
            return basis
        }
        if unsupportedModifierKey != nil {
            return FunctionPointerTypeSymbol(
                basis.Name,
                basis.IsManaged,
                basis.CallingConvention,
                basis.ParameterTypes,
                basis.ReturnType,
                basis.IsUnmanagedExtended,
                basis.UnmanagedConventions,
                basis.UnmanagedConventionClrTypes,
                basis.OwnerImageSet,
                basis.IsBuiltInOnlyOwnership,
                basis,
                kinds,
                resultKind,
                unsupportedModifierKey
            )
        }
        return RefKindCache.GetOrAddWithSuffix(
            basis,
            ImmutableArray[TypeSymbol].Empty,
            suffix.ToString(),
            () -> FunctionPointerTypeSymbol(
                basis.Name,
                basis.IsManaged,
                basis.CallingConvention,
                basis.ParameterTypes,
                basis.ReturnType,
                basis.IsUnmanagedExtended,
                basis.UnmanagedConventions,
                basis.UnmanagedConventionClrTypes,
                basis.OwnerImageSet,
                basis.IsBuiltInOnlyOwnership,
                basis,
                kinds,
                resultKind
            )
        )
    }

    /// Gets a value indicating whether this is a <em>managed</em> function
    /// pointer (ADR-0122 §9 / issue #1035, spelled `*func(T1, T2) R`) that
    /// is callable directly via the CIL `calli` opcode with the default
    /// managed calling convention. When `false` this is the
    /// <em>unmanaged</em> raw function pointer (ADR-0095, spelled
    /// `unmanaged[CC] (T1, T2) -> R`) whose ABI is given by
    /// (cref:CallingConvention).
    prop IsManaged bool {
        get;
    }

    /// Gets the unmanaged calling convention used to invoke through this pointer. Ignored when
    /// (cref:IsManaged) is `true` and meaningless when (cref:IsUnmanagedExtended) is `true`.
    prop CallingConvention CallingConvention {
        get;
    }

    /// Gets a value indicating whether this unmanaged pointer uses the open
    /// CLR calling-convention model (ADR-0095 v2 / issue #3611): the
    /// signature encodes `SignatureCallingConvention.Unmanaged` and the
    /// conventions (if any) ride as `CallConv*` modopts on the return
    /// type. `true` for bare `unmanaged (T) -> R`
    /// (platform default, empty (cref:UnmanagedConventions)) and for
    /// every non-legacy or combined `[CC, ...]` list.
    prop IsUnmanagedExtended bool {
        get;
    }

    /// Gets the open-model convention short names in source order (e.g.
    /// `Cdecl`, `SuppressGCTransition` — without the
    /// `CallConv` prefix). Empty for the bare platform-default form
    /// and for legacy/managed pointers.
    prop UnmanagedConventions ImmutableArray[string] {
        get;
    }

    /// Gets the resolved `System.Runtime.CompilerServices.CallConv{Name}`
    /// types matching (cref:UnmanagedConventions) pairwise; the
    /// emitter writes these as return-type modopts. Same staleness contract
    /// as (cref:TypeSymbol.ClrType) (cleared with the cache when the
    /// owning metadata load context is disposed).
    prop UnmanagedConventionClrTypes ImmutableArray[Type] {
        get;
    }

    /// Gets the function pointer's parameter types.
    prop ParameterTypes ImmutableArray[TypeSymbol] {
        get;
    }

    /// Gets the function pointer's return type. (cref:TypeSymbol.Void) for a void-returning pointer.
    prop ReturnType TypeSymbol {
        get;
    }

    /// Gets the number of parameters of the pointed-to function.
    prop Arity int32 -> ParameterTypes.Length

    /// Recursively substitutes this pointer's parameter and return types while
    /// preserving its managed/unmanaged ABI.
    /// @param substitute Substitution applied to each signature type.
    /// @returns This symbol when unchanged; otherwise the interned substituted symbol.
    internal func Substitute(substitute(TypeSymbol) -> TypeSymbol) FunctionPointerTypeSymbol {
        let parameters = ImmutableArray.CreateBuilder[TypeSymbol](ParameterTypes.Length)
        var changed = false
        for parameterType in ParameterTypes {
            let substituted = substitute(parameterType)
            parameters.Add(substituted)
            changed |= !object.ReferenceEquals(substituted, parameterType)
        }
        let returnType = substitute(ReturnType)
        changed |= !object.ReferenceEquals(returnType, ReturnType)
        if !changed {
            return this
        }
        return WithSignature(parameters.MoveToImmutable(), returnType)
    }

    /// Rebuilds signature positions without changing the calling convention.
    internal func WithSignature(
        parameters ImmutableArray[TypeSymbol],
        returnType TypeSymbol
    ) FunctionPointerTypeSymbol {
        let result = if IsManaged {
            GetManaged(parameters, returnType)
        } else if IsUnmanagedExtended {
            GetUnmanagedExtended(UnmanagedConventions, UnmanagedConventionClrTypes, parameters, returnType)
        } else {
            Get(CallingConvention, parameters, returnType)
        }
        if refKindBase == nil {
            return result
        }
        return result.WithRefKinds(parameterRefKinds, ReturnRefKind, UnsupportedModifierKey)
    }

    /// Compares ABI and signature positions using the caller's type-equivalence relation.
    internal func SignatureEquals(other FunctionPointerTypeSymbol, equivalent(TypeSymbol, TypeSymbol) -> bool) bool {
        if HasUnsupportedModifiers ||
            other.HasUnsupportedModifiers ||
            IsManaged != other.IsManaged ||
            IsUnmanagedExtended != other.IsUnmanagedExtended ||
            Arity != other.Arity {
            return false
        }
        if !IsManaged {
            if IsUnmanagedExtended {
                if UnmanagedConventions.Length != other.UnmanagedConventions.Length {
                    return false
                }
                for var i = 0; i < UnmanagedConventions.Length; i++ {
                    if UnmanagedConventions[i] != other.UnmanagedConventions[i] {
                        return false
                    }
                }
            } else if CallingConvention != other.CallingConvention {
                return false
            }
        }
        if ReturnRefKind != other.ReturnRefKind || !equivalent(ReturnType, other.ReturnType) {
            return false
        }
        for var i = 0; i < Arity; i++ {
            if GetParameterRefKind(i) != other.GetParameterRefKind(i) ||
                !equivalent(ParameterTypes[i], other.ParameterTypes[i]) {
                return false
            }
        }
        return true
    }

    shared {
        /// Maps a modified CLR signature through the caller's type projection, preserving its calling convention.
        internal func FromClrSignature(type Type, project(Type) -> TypeSymbol) FunctionPointerTypeSymbol {
            let parameters = ImmutableArray.CreateBuilder[TypeSymbol]()
            for parameter in type.GetFunctionPointerParameterTypes() {
                parameters.Add(ProjectSignaturePosition(parameter, project))
            }
            let returnType = type.GetFunctionPointerReturnType()
            let result = ProjectSignaturePosition(returnType, project)
            if !type.IsUnmanagedFunctionPointer {
                return ProjectSignatureModifiers(GetManaged(parameters.ToImmutable(), result), type, nil)
            }
            // An unmodified Type omits calling conventions, including legacy Cdecl. Do not infer a default ABI.
            if object.ReferenceEquals(type, type.UnderlyingSystemType) {
                throw InvalidOperationException(
                    "An unmanaged function pointer requires a modified CLR signature type; received ${type.GetType().FullName}."
                )
            }
            const Prefix = "System.Runtime.CompilerServices.CallConv"
            let conventions = type.GetFunctionPointerCallingConventions()
            var extended = false
            for modifier in returnType.GetOptionalCustomModifiers() {
                extended |= modifier.FullName?.StartsWith(Prefix, StringComparison.Ordinal) == true
            }
            // Reflection lists custom modifiers from the inside out. Source symbols and metadata emission use blob order.
            if extended {
                Array.Reverse(conventions)
            }
            let names = ImmutableArray.CreateBuilder[string](conventions.Length)
            for convention in conventions {
                let name = convention.FullName
                if name == nil || !name.StartsWith(Prefix, StringComparison.Ordinal) {
                    throw InvalidOperationException(
                        "A function pointer has an unknown CLR calling convention '${name ?? "<null>"}'."
                    )
                }
                names.Add(name.Substring(Prefix.Length))
            }
            if conventions.Length == 1 && !extended {
                let legacy CallingConvention? = switch names[0] {
                    case "Cdecl": CallingConvention.Cdecl
                    case "Stdcall": CallingConvention.StdCall
                    case "Thiscall": CallingConvention.ThisCall
                    case "Fastcall": CallingConvention.FastCall
                    default: nil
                }
                if legacy is {} callingConvention {
                    return ProjectSignatureModifiers(
                        Get(callingConvention, parameters.ToImmutable(), result),
                        type,
                        nil
                    )
                }
            }
            return ProjectSignatureModifiers(
                GetUnmanagedExtended(
                    names.MoveToImmutable(),
                    ImmutableArray.CreateRange(conventions),
                    parameters.ToImmutable(),
                    result
                ),
                type,
                nil
            )
        }

        internal func FromMetadataSignatureModifiers(
            pointer FunctionPointerTypeSymbol,
            metadata MetadataFunctionPointerTypeSymbol
        ) FunctionPointerTypeSymbol -> ProjectSignatureModifiers(pointer, nil, metadata)

        private func ProjectSignatureModifiers(
            pointer FunctionPointerTypeSymbol,
            clr Type?,
            metadata MetadataFunctionPointerTypeSymbol?
        ) FunctionPointerTypeSymbol {
            let kinds = ImmutableArray.CreateBuilder[RefKind](pointer.Arity)
            let unsupported = StringBuilder()
            let clrParameters = clr?.GetFunctionPointerParameterTypes()
            for var i = 0; i < pointer.Arity; i++ {
                kinds.Add(
                    if clrParameters != nil {
                        GetClrPositionRefKind(clrParameters[i], false, unsupported, i)
                    } else {
                        GetMetadataPositionRefKind(metadata!!.ParameterTypes[i], false, unsupported, i)
                    }
                )
            }
            let resultKind = if clr != nil {
                GetClrPositionRefKind(clr.GetFunctionPointerReturnType(), true, unsupported, -1)
            } else {
                GetMetadataPositionRefKind(metadata!!.ReturnType, true, unsupported, -1)
            }
            return pointer.WithRefKinds(
                kinds.MoveToImmutable(),
                resultKind,
                if unsupported.Length == 0 {
                    nil
                } else {
                    unsupported.ToString()
                }
            )
        }

        private func GetClrPositionRefKind(
            type Type,
            isReturn bool,
            unsupported StringBuilder,
            position int32
        ) RefKind {
            var kind = if type.IsByRef {
                RefKind.Ref
            } else {
                RefKind.None
            }
            for modifier in type.GetRequiredCustomModifiers() {
                ApplyPositionModifier(
                    &kind,
                    modifier.FullName ?? modifier.Name,
                    modifier.AssemblyQualifiedName ?? modifier.FullName ?? modifier.Name,
                    true,
                    isReturn,
                    unsupported,
                    position
                )
            }
            for modifier in type.GetOptionalCustomModifiers() {
                ApplyPositionModifier(
                    &kind,
                    modifier.FullName ?? modifier.Name,
                    modifier.AssemblyQualifiedName ?? modifier.FullName ?? modifier.Name,
                    false,
                    isReturn,
                    unsupported,
                    position
                )
            }
            return kind
        }

        internal func GetMetadataPositionRefKind(
            type TypeSymbol,
            isReturn bool,
            unsupported StringBuilder,
            position int32
        ) RefKind {
            var kind = if MetadataModifiers.Strip(type) is ByRefTypeSymbol {
                RefKind.Ref
            } else {
                RefKind.None
            }
            let modifiers = MetadataModifiers.Of(type)
            for required in[]bool{true, false} {
                for modifier in modifiers {
                    if modifier.IsRequired != required {
                        continue
                    }
                    let identity = MetadataTypeKeys.Of(modifier.Type)
                    let separator = identity.IndexOf('!')
                    let name = if separator >= 0 {
                        identity.Substring(separator + 1)
                    } else {
                        identity
                    }
                    ApplyPositionModifier(&kind, name, identity, required, isReturn, unsupported, position)
                }
            }
            return kind
        }

        private func ApplyPositionModifier(
            ref kind RefKind,
            name string,
            identity string,
            required bool,
            isReturn bool,
            unsupported StringBuilder,
            position int32
        ) {
            if required && kind == RefKind.Ref && name == "System.Runtime.InteropServices.InAttribute" {
                kind = if isReturn {
                    RefKind.RefReadOnly
                } else {
                    RefKind.In
                }
            } else if required &&
                kind == RefKind.Ref &&
                !isReturn &&
                name == "System.Runtime.InteropServices.OutAttribute" {
                kind = RefKind.Out
            } else if !required &&
                name == "System.Runtime.CompilerServices.RequiresLocationAttribute" &&
                !isReturn &&
                kind == RefKind.Ref {
                kind = RefKind.RefReadOnly
            } else if required || name == "System.Runtime.CompilerServices.RequiresLocationAttribute" {
                unsupported.Append(position).Append(':').Append(identity.Length).Append(':').Append(identity)
            }
        }

        private func ProjectSignaturePosition(type Type, project(Type) -> TypeSymbol) TypeSymbol {
            if type.IsByRef {
                return ByRefTypeSymbol.Get(project(type.GetElementType()!!))
            }
            return project(type)
        }

        private let Cache WeakTypeInternTable[FunctionPointerTypeSymbol] = WeakTypeInternTable[
            FunctionPointerTypeSymbol
        ]()
        private let RefKindCache WeakTypeInternTable[FunctionPointerTypeSymbol] = WeakTypeInternTable[
            FunctionPointerTypeSymbol
        ]()

        /// Returns the cached (cref:FunctionPointerTypeSymbol) for the
        /// given calling convention and signature.
        /// @param callingConvention The unmanaged calling convention.
        /// @param parameterTypes The parameter types.
        /// @param returnType The return type (use (cref:TypeSymbol.Void) for no return).
        /// @returns A cached (cref:FunctionPointerTypeSymbol).
        func Get(
            callingConvention CallingConvention,
            parameterTypes ImmutableArray[TypeSymbol],
            returnType TypeSymbol?
        ) FunctionPointerTypeSymbol {
            let effectiveReturn = returnType ?? TypeSymbol.Void
            let (ownerSet, isBuiltInOnly) = TypeSymbol.CombineOwnership(parameterTypes, effectiveReturn)
            if ownerSet != nil {
                return ownerSet.GetSourceFunctionPointer(
                    isManaged: false,
                    callingConvention,
                    isUnmanagedExtended: false,
                    ImmutableArray[string].Empty,
                    parameterTypes,
                    effectiveReturn
                )
            }
            let displayName = BuildDisplayName(callingConvention, parameterTypes, effectiveReturn)
            let suffix = BuildCacheSuffix("u", callingConvention.ToString(), parameterTypes, effectiveReturn)
            return Cache.GetOrAddWithSuffix(
                effectiveReturn,
                parameterTypes,
                suffix,
                () -> FunctionPointerTypeSymbol(
                    displayName,
                    isManaged: false,
                    callingConvention,
                    parameterTypes,
                    effectiveReturn,
                    ownerImageSet: nil,
                    isBuiltInOnly: isBuiltInOnly
                )
            )
        }

        /// Returns the cached open-model unmanaged
        /// (cref:FunctionPointerTypeSymbol) (ADR-0095 v2 / issue #3611):
        /// bare `unmanaged (T) -> R` when [`conventions`](paramref)
        /// is empty (the platform-default ABI), otherwise
        /// `unmanaged[CC, ...] (T) -> R` whose conventions encode as
        /// `CallConv*` return-type modopts in source order.
        /// @param conventions The convention short names in source order (may be empty).
        /// @param conventionClrTypes The resolved `CallConv{Name}` types, pairwise with
        /// [`conventions`](paramref).
        /// @param parameterTypes The parameter types.
        /// @param returnType The return type (use (cref:TypeSymbol.Void) for no return).
        /// @returns A cached open-model (cref:FunctionPointerTypeSymbol).
        func GetUnmanagedExtended(
            conventions ImmutableArray[string],
            conventionClrTypes ImmutableArray[Type],
            parameterTypes ImmutableArray[TypeSymbol],
            returnType TypeSymbol?
        ) FunctionPointerTypeSymbol {
            let effectiveReturn = returnType ?? TypeSymbol.Void
            let normalizedConventions = if conventions.IsDefault {
                ImmutableArray[string].Empty
            } else {
                conventions
            }
            let normalizedClrTypes = if conventionClrTypes.IsDefault {
                ImmutableArray[Type].Empty
            } else {
                conventionClrTypes
            }
            var isBuiltInOnly = false
            if normalizedClrTypes.IsEmpty {
                let (ownerSet, partsBuiltInOnly) = TypeSymbol.CombineOwnership(parameterTypes, effectiveReturn)
                if ownerSet != nil {
                    return ownerSet.GetSourceFunctionPointer(
                        isManaged: false,
                        CallingConvention.Winapi,
                        isUnmanagedExtended: true,
                        normalizedConventions,
                        parameterTypes,
                        effectiveReturn
                    )
                }
                isBuiltInOnly = partsBuiltInOnly
            }
            let displayName = BuildExtendedDisplayName(normalizedConventions, parameterTypes, effectiveReturn)
            let suffix = BuildCacheSuffix(
                "ux",
                string.Join(",", normalizedConventions),
                parameterTypes,
                effectiveReturn
            )
            let builtInOnly = isBuiltInOnly
            return Cache.GetOrAddWithSuffix(
                effectiveReturn,
                parameterTypes,
                normalizedClrTypes,
                suffix,
                () -> FunctionPointerTypeSymbol(
                    displayName,
                    isManaged: false,
                    CallingConvention.Winapi,
                    parameterTypes,
                    effectiveReturn,
                    isUnmanagedExtended: true,
                    normalizedConventions,
                    normalizedClrTypes,
                    ownerImageSet: nil,
                    isBuiltInOnly: builtInOnly
                )
            )
        }

        /// Returns the cached <em>managed</em> (cref:FunctionPointerTypeSymbol)
        /// for the given signature (ADR-0122 §9 / issue #1035, spelled
        /// `*func(T1, T2) R`). Managed function pointers use the default
        /// managed calling convention and are callable directly via `calli`.
        /// @param parameterTypes The parameter types.
        /// @param returnType The return type (use (cref:TypeSymbol.Void) for no return).
        /// @returns A cached managed (cref:FunctionPointerTypeSymbol).
        func GetManaged(parameterTypes ImmutableArray[TypeSymbol], returnType TypeSymbol?) FunctionPointerTypeSymbol {
            let effectiveReturn = returnType ?? TypeSymbol.Void
            let (ownerSet, isBuiltInOnly) = TypeSymbol.CombineOwnership(parameterTypes, effectiveReturn)
            if ownerSet != nil {
                return ownerSet.GetSourceFunctionPointer(
                    isManaged: true,
                    CallingConvention.Winapi,
                    isUnmanagedExtended: false,
                    ImmutableArray[string].Empty,
                    parameterTypes,
                    effectiveReturn
                )
            }
            let displayName = BuildManagedDisplayName(parameterTypes, effectiveReturn)
            let suffix = BuildCacheSuffix("m", nil, parameterTypes, effectiveReturn)
            return Cache.GetOrAddWithSuffix(
                effectiveReturn,
                parameterTypes,
                suffix,
                () -> FunctionPointerTypeSymbol(
                    displayName,
                    isManaged: true,
                    CallingConvention.Winapi,
                    parameterTypes,
                    effectiveReturn,
                    ownerImageSet: nil,
                    isBuiltInOnly: isBuiltInOnly
                )
            )
        }

        internal func CreateForSet(
            isManaged bool,
            callingConvention CallingConvention,
            isUnmanagedExtended bool,
            unmanagedConventions ImmutableArray[string],
            parameterTypes ImmutableArray[TypeSymbol],
            returnType TypeSymbol,
            ownerImageSet ReferenceImageSet
        ) FunctionPointerTypeSymbol {
            if isManaged {
                return FunctionPointerTypeSymbol(
                    BuildManagedDisplayName(parameterTypes, returnType),
                    isManaged: true,
                    CallingConvention.Winapi,
                    parameterTypes,
                    returnType,
                    ownerImageSet: ownerImageSet,
                    isBuiltInOnly: false
                )
            }
            if isUnmanagedExtended {
                return FunctionPointerTypeSymbol(
                    BuildExtendedDisplayName(unmanagedConventions, parameterTypes, returnType),
                    isManaged: false,
                    CallingConvention.Winapi,
                    parameterTypes,
                    returnType,
                    isUnmanagedExtended: true,
                    unmanagedConventions,
                    ImmutableArray[Type].Empty,
                    ownerImageSet: ownerImageSet,
                    isBuiltInOnly: false
                )
            }
            return FunctionPointerTypeSymbol(
                BuildDisplayName(callingConvention, parameterTypes, returnType),
                isManaged: false,
                callingConvention,
                parameterTypes,
                returnType,
                ownerImageSet: ownerImageSet,
                isBuiltInOnly: false
            )
        }

        /// Removes all entries from the static type cache. Called by
        /// (cref:ReferenceResolver.Dispose) to release stale
        /// (cref:Type) objects backed by a disposed metadata load context
        /// that would otherwise pin the context's memory indefinitely.
        internal func ClearCache() {
            Cache.Clear()
            RefKindCache.Clear()
        }

        internal func GetFallbackBranchNodeWeakRefsForTest(value FunctionPointerTypeSymbol) System
            .Collections
            .Generic
            .List[WeakReference] -> Cache.GetBranchNodeWeakRefsForTest(value)

        private func BuildCacheSuffix(
            kindTag string,
            callingConventionTag string?,
            parameterTypes ImmutableArray[TypeSymbol],
            returnType TypeSymbol
        ) string {
            var needsStructural = WeakTypeInternTable[FunctionPointerTypeSymbol].NeedsStructuralSuffix(returnType)
            if !needsStructural && !parameterTypes.IsDefaultOrEmpty {
                for var i = 0; i < parameterTypes.Length; i++ {
                    if WeakTypeInternTable[FunctionPointerTypeSymbol].NeedsStructuralSuffix(parameterTypes[i]) {
                        needsStructural = true
                        break
                    }
                }
            }
            if !needsStructural {
                return if callingConventionTag == nil {
                    kindTag
                } else {
                    kindTag + ":" + callingConventionTag
                }
            }
            return BuildIdentityKey(kindTag, callingConventionTag, parameterTypes, returnType)
        }

        /// Issue #1624: builds an identity-correct cache key using
        /// (cref:FunctionTypeSymbol.AppendIdentityKey) — the same builder
        /// (cref:FunctionTypeSymbol) and (cref:TupleTypeSymbol) use —
        /// so two distinct types that merely share a display name (e.g. a
        /// same-named parameter type loaded from different compilations) never
        /// alias in this process-wide cache.
        private func BuildIdentityKey(
            kindTag string,
            callingConventionTag string?,
            parameterTypes ImmutableArray[TypeSymbol],
            returnType TypeSymbol
        ) string {
            let sb = StringBuilder()
            sb.Append('!').Append(kindTag)
            if callingConventionTag != nil {
                sb.Append('[').Append(callingConventionTag).Append(']')
            }
            sb.Append('(')
            for var i = 0; i < parameterTypes.Length; i++ {
                if i > 0 {
                    sb.Append(',')
                }
                FunctionTypeSymbol.AppendIdentityKey(sb, parameterTypes[i])
            }
            sb.Append(")->")
            FunctionTypeSymbol.AppendIdentityKey(sb, returnType)
            return sb.ToString()
        }

        private func BuildManagedDisplayName(parameterTypes ImmutableArray[TypeSymbol], returnType TypeSymbol) string {
            // ADR-0122 §9 / issue #1035: managed function pointer `*func(T1, T2) R`,
            // consistent with the `*T` pointer prefix and the `func name(params) Ret`
            // declaration form.
            let sb = StringBuilder()
            sb.Append("*func(")
            for var i = 0; i < parameterTypes.Length; i++ {
                if i > 0 {
                    sb.Append(", ")
                }
                sb.Append(parameterTypes[i]?.Name ?? "?")
            }
            sb.Append(')')
            if returnType != TypeSymbol.Void {
                sb.Append(' ').Append(returnType?.Name ?? "?")
            }
            return sb.ToString()
        }

        private func BuildExtendedDisplayName(
            conventions ImmutableArray[string],
            parameterTypes ImmutableArray[TypeSymbol],
            returnType TypeSymbol
        ) string {
            // ADR-0095 v2: the canonical display form mirrors the source
            // spelling — bare `unmanaged (T) -> R` for the platform default,
            // `unmanaged[Cdecl, SuppressGCTransition] (T) -> R` for a list.
            let sb = StringBuilder()
            sb.Append("unmanaged")
            if !conventions.IsEmpty {
                sb.Append('[').Append(string.Join(", ", conventions)).Append(']')
            }
            sb.Append(" (")
            for var i = 0; i < parameterTypes.Length; i++ {
                if i > 0 {
                    sb.Append(", ")
                }
                sb.Append(parameterTypes[i]?.Name ?? "?")
            }
            sb.Append(") -> ")
            sb.Append(
                if returnType == TypeSymbol.Void {
                    "void"
                } else {
                    returnType?.Name ?? "?"
                }
            )
            return sb.ToString()
        }

        private func BuildDisplayName(
            callingConvention CallingConvention,
            parameterTypes ImmutableArray[TypeSymbol],
            returnType TypeSymbol
        ) string {
            // ADR-0095 §2: the canonical display form mirrors the source
            // spelling — `unmanaged[Cdecl] (T1, T2, ...) -> R`.
            let sb = StringBuilder()
            sb.Append("unmanaged[").Append(callingConvention).Append("] (")
            for var i = 0; i < parameterTypes.Length; i++ {
                if i > 0 {
                    sb.Append(", ")
                }
                sb.Append(parameterTypes[i]?.Name ?? "?")
            }
            sb.Append(") -> ")
            sb.Append(
                if returnType == TypeSymbol.Void {
                    "void"
                } else {
                    returnType?.Name ?? "?"
                }
            )
            return sb.ToString()
        }
    }
}
