// <copyright file="MetadataNullability.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

/// The nullability of one signature position of a handle-backed member (ADR-0209 section 5, "One decoder").
/// @remarks A position is deferred when its type has inner positions (type arguments, array elements, tuples) or is a
/// shape this stage does not read. A deferred position keeps its nullability-free structure, and the comparison skips it.
internal class MetadataNullablePosition {
    internal init(type TypeSymbol, state ClrNullabilityState, isDeferred bool) {
        Type = type
        State = state
        IsDeferred = isDeferred
    }

    /// Gets the position type with nullability applied. For a deferred position it is the structure as decoded.
    internal prop Type TypeSymbol

    /// Gets what the declaration says about the position's outermost reference position.
    internal prop State ClrNullabilityState

    /// Gets whether the position has inner positions or a shape that a later stage reads.
    internal prop IsDeferred bool
}

/// The nullability of the positions of a method signature: the return value, then each parameter.
internal class MetadataNullableSignature {
    internal init(returnPosition MetadataNullablePosition, parameters ImmutableArray[MetadataNullablePosition]) {
        Return = returnPosition
        Parameters = parameters
    }

    internal prop Return MetadataNullablePosition

    internal prop Parameters ImmutableArray[MetadataNullablePosition]
}

/// The metadata-side half of the nullability funnel (ADR-0193, ADR-0209 section 5).
/// @remarks It reads the `[Nullable]` and `[NullableContext]` bytes from the attribute blobs, with the same fallback
/// chain as (cref:ClrNullability.ReadNullableFlags), classifies them with (cref:ClrNullability.ClassifyPosition), and
/// applies them with (cref:NullabilityImportRule.ApplyConcrete). It computes nothing that those three do not. Only the
/// positions with no inner position are read in this stage.
internal shared class MetadataNullability {
    private let AttributeNamespace string = "System.Runtime.CompilerServices"
    private let NullableName string = "NullableAttribute"
    private let NullableContextName string = "NullableContextAttribute"

    /// Reads the declared bytes of a position: its own `[Nullable]`, else the first `[NullableContext]` of the holders,
    /// in order. No bytes at all give the empty array, which classifies as oblivious.
    /// @param own The member row that carries `[Nullable]` for the position (a `Param` row, a field, a property).
    /// @param holders The rows searched for `[NullableContext]`, innermost first.
    @NullabilityFunnel
    internal func ReadFlags(module MetadataModule, own EntityHandle, holders IEnumerable[EntityHandle]) ImmutableArray[
        uint8
    ] {
        if !own.IsNil {
            let flags = ReadRaw(module, own, false)
            if !flags.IsDefault {
                return flags
            }
        }
        for holder in holders {
            let context = ReadRaw(module, holder, true)
            if !context.IsDefault {
                return context
            }
        }
        return ImmutableArray[uint8].Empty
    }

    /// Lists the rows that can carry `[NullableContext]` for a member of a type, innermost first:
    /// an optional member row, the type, then the types that enclose it.
    internal func ContextHolders(module MetadataModule, member EntityHandle, type TypeDefinitionHandle) List[
        EntityHandle
    ] {
        let holders = List[EntityHandle]()
        if !member.IsNil {
            holders.Add(member)
        }
        var current = type
        while !current.IsNil {
            holders.Add(current)
            current = module.Reader.GetTypeDefinition(current).GetDeclaringType()
        }
        return holders
    }

    /// Reads the nullability of one position from its structure and its bytes.
    /// The structure may be by-ref and may carry custom modifiers; both are kept around the result.
    /// When `liftNullDefault` is true, an optional null default widens a reference position to stated nullable
    /// through (cref:NullabilityImportRule.ApplyNullDefaultLift) while keeping `State` as the declared state (Q9).
    @NullabilityFunnel
    internal func ApplyPosition(
        set ReferenceImageSet,
        structure TypeSymbol,
        flags ImmutableArray[uint8],
        liftNullDefault bool = false
    ) MetadataNullablePosition {
        let outer = MetadataModifiers.Of(structure)
        var core = MetadataModifiers.Strip(structure)
        var byRef ByRefTypeSymbol? = nil
        var inner = ImmutableArray[MetadataCustomModifier].Empty
        if core is ByRefTypeSymbol peeled {
            byRef = peeled
            inner = MetadataModifiers.Of(peeled.PointeeType)
            core = MetadataModifiers.Strip(peeled.PointeeType)
        }
        let state = ClrNullability.ClassifyPosition(flags, 0)
        if !IsSinglePosition(core) {
            return MetadataNullablePosition(structure, state, true)
        }
        var applied = NullabilityImportRule.ApplyConcrete(core, state)
        if liftNullDefault {
            applied = NullabilityImportRule.ApplyNullDefaultLift(applied)
        }
        if !inner.IsEmpty {
            applied = set.GetModified(applied, inner)
        }
        if byRef != nil {
            applied = ByRefTypeSymbol.Get(applied)
        }
        if !outer.IsEmpty {
            applied = set.GetModified(applied, outer)
        }
        return MetadataNullablePosition(applied, state, false)
    }

    /// Substitutes [`openStructure`](paramref) through [`typeMap`](paramref) while applying the
    /// declaration's `[Nullable]` / `[NullableContext]` bytes through (cref:NullabilityImportRule)
    /// across both top-level and nested positions (ADR-0193, ADR-0209 PR 6b).
    internal func ApplyPositionSubstituted(
        set ReferenceImageSet,
        openStructure TypeSymbol,
        flags ImmutableArray[uint8],
        typeMap MetadataTypeMap,
        liftNullDefault bool = false,
        context CompilationImportContext? = nil
    ) TypeSymbol {
        var flagIndex = 0
        return ApplyPositionSubstitutedCore(set, openStructure, flags, &flagIndex, typeMap, context, liftNullDefault)
    }

    /// Reads the nullability-applied return type of [`method`](paramref), optionally specialized
    /// for [`declaringTypeArguments`](paramref) (ADR-0193, ADR-0209 PR 6b).
    internal func ApplyMethodReturnType(
        method MetadataMethodSymbol,
        declaringTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        context CompilationImportContext? = nil
    ) TypeSymbol {
        let module = method.Owner.Module
        let reader = module.Reader
        let definition = reader.GetMethodDefinition(method.Handle)
        let holders = ContextHolders(module, method.Handle, definition.GetDeclaringType())
        var returnRow = default(EntityHandle)
        for handle in definition.GetParameters() {
            if reader.GetParameter(handle).SequenceNumber == 0 {
                returnRow = handle
                break
            }
        }
        let flags = ReadFlags(module, returnRow, holders)
        let typeMap = if declaringTypeArguments.IsDefaultOrEmpty {
            MetadataTypeMap.Empty
        } else {
            MetadataTypeMap.ForType(method.Owner, declaringTypeArguments)
        }
        return ApplyPositionSubstituted(module.Set, method.Signature.ReturnType, flags, typeMap, false, context)
    }

    /// Reads the nullability-applied return type and parameters of [`method`](paramref), optionally
    /// specialized for [`declaringTypeArguments`](paramref) (ADR-0193, ADR-0209 PR 6b).
    internal func ApplyMethodSignature(
        method MetadataMethodSymbol,
        declaringTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        context CompilationImportContext? = nil
    )(ReturnType TypeSymbol, Parameters ImmutableArray[MetadataParameter]) {
        let module = method.Owner.Module
        let reader = module.Reader
        let definition = reader.GetMethodDefinition(method.Handle)
        let holders = ContextHolders(module, method.Handle, definition.GetDeclaringType())
        var returnRow = default(EntityHandle)
        for handle in definition.GetParameters() {
            if reader.GetParameter(handle).SequenceNumber == 0 {
                returnRow = handle
                break
            }
        }
        let typeMap = if declaringTypeArguments.IsDefaultOrEmpty {
            MetadataTypeMap.Empty
        } else {
            MetadataTypeMap.ForType(method.Owner, declaringTypeArguments)
        }
        let signature = method.Signature
        let returnType = ApplyPositionSubstituted(
            module.Set,
            signature.ReturnType,
            ReadFlags(module, returnRow, holders),
            typeMap,
            false,
            context
        )
        let paramBuilder = ImmutableArray.CreateBuilder[MetadataParameter](signature.Parameters.Length)
        for parameter in signature.Parameters {
            let paramType = ApplyPositionSubstituted(
                module.Set,
                parameter.Type,
                ReadFlags(module, parameter.Handle, holders),
                typeMap,
                parameter.IsNullDefault,
                context
            )
            paramBuilder.Add(
                MetadataParameter(
                    parameter.Name,
                    parameter.Ordinal,
                    paramType,
                    parameter.Attributes,
                    module,
                    parameter.Handle
                )
            )
        }
        return (returnType, paramBuilder.MoveToImmutable())
    }

    /// Reads the nullability-applied property type of [`property`](paramref), optionally specialized
    /// for [`declaringTypeArguments`](paramref) (ADR-0193, ADR-0209 PR 6b).
    internal func ApplyPropertyType(
        property MetadataPropertySymbol,
        declaringTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        context CompilationImportContext? = nil
    ) TypeSymbol {
        let module = property.Owner.Module
        let holders = ContextHolders(module, default(EntityHandle), property.Owner.Handle)
        let flags = ReadFlags(module, property.Handle, holders)
        let typeMap = if declaringTypeArguments.IsDefaultOrEmpty {
            MetadataTypeMap.Empty
        } else {
            MetadataTypeMap.ForType(property.Owner, declaringTypeArguments)
        }
        return ApplyPositionSubstituted(module.Set, property.Signature.ReturnType, flags, typeMap, false, context)
    }

    /// Reads the nullability-applied field type of [`field`](paramref), optionally specialized
    /// for [`declaringTypeArguments`](paramref) (ADR-0193, ADR-0209 PR 6b).
    internal func ApplyFieldType(
        field MetadataFieldSymbol,
        declaringTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        context CompilationImportContext? = nil
    ) TypeSymbol {
        let module = field.Owner.Module
        let holders = ContextHolders(module, default(EntityHandle), field.Owner.Handle)
        let flags = ReadFlags(module, field.Handle, holders)
        let typeMap = if declaringTypeArguments.IsDefaultOrEmpty {
            MetadataTypeMap.Empty
        } else {
            MetadataTypeMap.ForType(field.Owner, declaringTypeArguments)
        }
        return ApplyPositionSubstituted(module.Set, field.FieldType, flags, typeMap, false, context)
    }

    /// Reads the nullability-applied handler type of [`ev`](paramref), optionally specialized
    /// for [`declaringTypeArguments`](paramref) (ADR-0193, ADR-0209 PR 6b).
    internal func ApplyEventHandlerType(
        ev MetadataEventSymbol,
        declaringTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        context CompilationImportContext? = nil
    ) TypeSymbol {
        let module = ev.Owner.Module
        let holders = ContextHolders(module, default(EntityHandle), ev.Owner.Handle)
        let flags = ReadFlags(module, ev.Handle, holders)
        let typeMap = if declaringTypeArguments.IsDefaultOrEmpty {
            MetadataTypeMap.Empty
        } else {
            MetadataTypeMap.ForType(ev.Owner, declaringTypeArguments)
        }
        return ApplyPositionSubstituted(module.Set, ev.HandlerType, flags, typeMap, false, context)
    }

    @NullabilityFunnel
    private func ApplyPositionSubstitutedCore(
        set ReferenceImageSet,
        structure TypeSymbol,
        flags ImmutableArray[uint8],
        ref flagIndex int32,
        typeMap MetadataTypeMap,
        context CompilationImportContext?,
        liftNullDefault bool = false
    ) TypeSymbol {
        let outerModifiers = MetadataModifiers.Of(structure)
        let core = MetadataModifiers.Strip(structure)
        if core is ByRefTypeSymbol byRef {
            let appliedPointee = ApplyPositionSubstitutedCore(
                set,
                byRef.PointeeType,
                flags,
                &flagIndex,
                typeMap,
                context,
                liftNullDefault
            )
            return ReapplyModifiers(set, ByRefTypeSymbol.Get(appliedPointee), outerModifiers, typeMap, context)
        }
        var applied TypeSymbol
        if core is TypeParameterSymbol tp {
            let resolved = typeMap.Resolve(tp)
            // CLR generic parameters with a `struct` constraint still occupy an
            // explicit `0` placeholder byte in `[Nullable]` metadata (NullableFlagsBuilder.gs:551-556).
            let state = ClrNullability.ClassifyPosition(flags, flagIndex)
            flagIndex++
            if tp.HasValueTypeConstraint || tp.HasUnmanagedConstraint {
                applied = resolved
            } else {
                applied = if object.ReferenceEquals(resolved, tp) {
                    NullabilityImportRule.ApplyConcrete(tp, state)
                } else {
                    NullabilityImportRule.ApplyOpenSlot(resolved, state)
                }
            }
        } else if core.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            let appliedUnderlying = ApplyPositionSubstitutedCore(
                set,
                nullableUnderlying,
                flags,
                &flagIndex,
                typeMap,
                context,
                false
            )
            applied = NullabilityImportRule.RestorePeeledNullable(appliedUnderlying)
        } else if core is MetadataArrayTypeSymbol arr {
            let arrayState = ClrNullability.ClassifyPosition(flags, flagIndex)
            flagIndex++
            let appliedElem = ApplyPositionSubstitutedCore(
                set,
                arr.ElementType,
                flags,
                &flagIndex,
                typeMap,
                context,
                false
            )
            let rebuilt TypeSymbol = if set.IsConsumerIndependent(appliedElem) {
                if arr.IsVector {
                    set.GetArray(appliedElem)
                } else {
                    set.GetNonVectorArray(appliedElem)
                }
            } else if context != nil && object.ReferenceEquals(context.ImageSet, set) {
                if arr.IsVector {
                    context.GetArray(appliedElem)
                } else {
                    context.GetNonVectorArray(appliedElem)
                }
            } else {
                MetadataArrayTypeSymbol(appliedElem, arr.IsVector, ownerImageSet: nil, isCompilationOwned: true)
            }
            applied = NullabilityImportRule.ApplyConcrete(rebuilt, arrayState)
        } else if core is RectangularArrayTypeSymbol rect {
            let arrayState = ClrNullability.ClassifyPosition(flags, flagIndex)
            flagIndex++
            let appliedElem = ApplyPositionSubstitutedCore(
                set,
                rect.ElementType,
                flags,
                &flagIndex,
                typeMap,
                context,
                false
            )
            applied = NullabilityImportRule.ApplyConcrete(
                RectangularArrayTypeSymbol.Get(appliedElem, rect.Rank),
                arrayState
            )
        } else if core is ConstructedMetadataTypeSymbol constructed {
            if constructed.TypeArguments.Length == 1 && set.IsWellKnown(
                constructed.Definition.Module,
                constructed.Definition.Handle,
                SpecialType.Nullable
            ) {
                let appliedUnderlying = ApplyPositionSubstitutedCore(
                    set,
                    constructed.TypeArguments[0],
                    flags,
                    &flagIndex,
                    typeMap,
                    context,
                    false
                )
                applied = NullabilityImportRule.RestorePeeledNullable(appliedUnderlying)
            } else {
                let isValue = constructed.Definition.Kinds.IsValueType
                // Closed generic value types (other than Nullable<T>) occupy a leading `0`
                // placeholder byte before their type arguments (ClrNullability.gs:804-817,
                // NullableFlagsBuilder.gs:696-704).
                let outerState = ClrNullability.ClassifyPosition(flags, flagIndex)
                flagIndex++
                let appliedArgs = ImmutableArray.CreateBuilder[TypeSymbol](constructed.TypeArguments.Length)
                for arg in constructed.TypeArguments {
                    appliedArgs.Add(ApplyPositionSubstitutedCore(set, arg, flags, &flagIndex, typeMap, context, false))
                }
                let builtArgs = appliedArgs.MoveToImmutable()
                let rebuilt TypeSymbol = if MetadataTypeSubstitution.TryConstruct(
                    set,
                    constructed.Definition,
                    builtArgs,
                    out var constructedResult,
                    context
                ) &&
                    constructedResult != nil {
                    constructedResult
                } else {
                    ConstructedMetadataTypeSymbol(constructed.Definition, builtArgs)
                }
                applied = if isValue {
                    rebuilt
                } else {
                    NullabilityImportRule.ApplyConcrete(rebuilt, outerState)
                }
            }
        } else if core is MetadataFunctionPointerTypeSymbol fp {
            // Function pointers occupy a leading `0` placeholder byte before their return and
            // parameter positions (ClrNullability.gs:787-792, 919-930).
            flagIndex++
            let appliedReturn = ApplyPositionSubstitutedCore(
                set,
                fp.ReturnType,
                flags,
                &flagIndex,
                typeMap,
                context,
                false
            )
            let appliedParams = ImmutableArray.CreateBuilder[TypeSymbol](fp.ParameterTypes.Length)
            for paramType in fp.ParameterTypes {
                appliedParams.Add(
                    ApplyPositionSubstitutedCore(set, paramType, flags, &flagIndex, typeMap, context, false)
                )
            }
            let builtParams = appliedParams.MoveToImmutable()
            applied = InternFunctionPointer(
                set,
                context,
                fp.Header,
                fp.RequiredParameterCount,
                appliedReturn,
                builtParams
            )
        } else if core is PointerTypeSymbol ptr {
            flagIndex++
            let appliedPointee = ApplyPositionSubstitutedCore(
                set,
                ptr.PointeeType,
                flags,
                &flagIndex,
                typeMap,
                context,
                false
            )
            applied = PointerTypeSymbol.Get(appliedPointee)
        } else if object.ReferenceEquals(core, TypeSymbol.Void) ||
            (core is MetadataTypeSymbol voidDef && voidDef.Module.IsCoreLibrary && voidDef.FullName == "System.Void") {
            applied = core
        } else if NullabilityImportRule.ClassifyArgument(core) == TypeArgumentKind.Value {
            applied = core
        } else {
            let state = ClrNullability.ClassifyPosition(flags, flagIndex)
            flagIndex++
            applied = NullabilityImportRule.ApplyConcrete(core, state)
        }
        if liftNullDefault {
            applied = NullabilityImportRule.ApplyNullDefaultLift(applied)
        }
        return ReapplyModifiers(set, applied, outerModifiers, typeMap, context)
    }

    private func ReapplyModifiers(
        set ReferenceImageSet,
        type TypeSymbol,
        modifiers ImmutableArray[MetadataCustomModifier],
        typeMap MetadataTypeMap,
        context CompilationImportContext?
    ) TypeSymbol {
        if modifiers.IsDefaultOrEmpty {
            return type
        }
        var changed = false
        let subBuilder = ImmutableArray.CreateBuilder[MetadataCustomModifier](modifiers.Length)
        for modifier in modifiers {
            let subModType = MetadataTypeSubstitution.Substitute(set, modifier.Type, typeMap, context)
            if !object.ReferenceEquals(subModType, modifier.Type) {
                changed = true
            }
            subBuilder.Add(MetadataCustomModifier(subModType, modifier.IsRequired))
        }
        let finalModifiers = if changed {
            subBuilder.MoveToImmutable()
        } else {
            modifiers
        }
        if set.IsConsumerIndependent(type) && AllModifiersConsumerIndependent(set, finalModifiers) {
            return set.GetModified(type, finalModifiers)
        }
        if context != nil && object.ReferenceEquals(context.ImageSet, set) {
            return context.GetModified(type, finalModifiers)
        }
        return MetadataModifiedTypeSymbol(type, finalModifiers, ownerImageSet: nil, isCompilationOwned: true)
    }

    private func InternFunctionPointer(
        set ReferenceImageSet,
        context CompilationImportContext?,
        header SignatureHeader,
        requiredParameterCount int32,
        returnType TypeSymbol,
        parameterTypes ImmutableArray[TypeSymbol]
    ) MetadataFunctionPointerTypeSymbol {
        if set.IsConsumerIndependent(returnType) && AllTypesConsumerIndependent(set, parameterTypes) {
            return set.GetFunctionPointer(header, requiredParameterCount, returnType, parameterTypes)
        }
        if context != nil && object.ReferenceEquals(context.ImageSet, set) {
            return context.GetFunctionPointer(header, requiredParameterCount, returnType, parameterTypes)
        }
        return MetadataFunctionPointerTypeSymbol(
            header,
            requiredParameterCount,
            returnType,
            parameterTypes,
            ownerImageSet: nil,
            isCompilationOwned: true
        )
    }

    private func AllTypesConsumerIndependent(set ReferenceImageSet, types ImmutableArray[TypeSymbol]) bool {
        for type in types {
            if !set.IsConsumerIndependent(type) {
                return false
            }
        }
        return true
    }

    private func AllModifiersConsumerIndependent(
        set ReferenceImageSet,
        modifiers ImmutableArray[MetadataCustomModifier]
    ) bool {
        for modifier in modifiers {
            if !set.IsConsumerIndependent(modifier.Type) {
                return false
            }
        }
        return true
    }

    /// Tells whether a position type has exactly one position of its own: a built-in, a non-generic definition, a type
    /// parameter, or a `Nullable<T>` over such a value type. Anything with type arguments, an element type, tuple
    /// elements or a pointer is read by a later stage.
    internal func IsSinglePosition(type TypeSymbol) bool {
        // Custom modifiers are data beside the type: they never add a position (reflection does not show them either).
        if type is MetadataModifiedTypeSymbol modified {
            return IsSinglePosition(modified.Unmodified)
        }
        if type.TryGetStatedNullableUnderlying(out var underlying) {
            return IsSinglePosition(underlying)
        }
        if type is TypeParameterSymbol {
            return true
        }
        if type is MetadataTypeSymbol definition {
            return definition.GenericParameters.Length == 0
        }
        return MetadataTypeKeys.IsBuiltIn(type)
    }

    /// The reflection-type side of (cref:IsSinglePosition), for the comparison.
    internal func IsSinglePosition(type Type) bool {
        if type.IsGenericParameter {
            return true
        }
        // Only the core library's `Nullable<T>` is a stated nullable; a namesake is an ordinary generic type.
        if type.IsGenericType &&
            !type.IsGenericTypeDefinition &&
            type.GetGenericTypeDefinition().FullName == "System.Nullable`1" &&
            MetadataTypeKeys.IsCoreLibrary(type.GetGenericTypeDefinition().Assembly) {
            return IsSinglePosition(type.GetGenericArguments()[0])
        }
        return !type.IsGenericType && !type.IsArray && !type.IsPointer && !type.IsByRef && !type.IsFunctionPointer
    }

    /// Spells a position's mark: `?` for a stated nullable, `!` for a platform type, empty for the rest.
    /// A deferred position is `~`. The one spelling for the symbol and the legacy side.
    internal func Mark(type TypeSymbol, isDeferred bool) string {
        if isDeferred {
            return "~"
        }
        // A by-ref or modified position has the mark of the type beneath.
        let core = MetadataModifiers.Strip(type)
        if core is ByRefTypeSymbol byRef {
            return Mark(byRef.PointeeType, false)
        }
        if core.IsStatedNullable {
            return Mark(ImportedReferenceNullability.Nullable)
        }
        return if core.ReferenceNullability == ReferenceNullabilityKind.Platform {
            Mark(ImportedReferenceNullability.Platform)
        } else {
            Mark(ImportedReferenceNullability.Unchanged)
        }
    }

    /// Spells the mark of a decision of (cref:NullabilityImportRule): the same characters as (cref:Mark(TypeSymbol, bool)).
    internal func Mark(decision ImportedReferenceNullability) string -> switch decision {
        case ImportedReferenceNullability.Nullable: "?"
        case ImportedReferenceNullability.Platform: "!"
        default: ""
    }

    // ---- attribute blobs

    private func ReadRaw(module MetadataModule, entity EntityHandle, context bool) ImmutableArray[uint8] {
        let reader = module.Reader
        for attributeHandle in reader.GetCustomAttributes(entity) {
            let attribute = reader.GetCustomAttribute(attributeHandle)
            if !IsAttribute(
                reader,
                attribute,
                if context {
                    NullableContextName
                } else {
                    NullableName
                }
            ) {
                continue
            }
            // NullableAttribute has two constructors: (byte) and (byte[]). The constructor's own signature says which
            // one the blob was written for; the blob's length does not (named arguments can follow either).
            let decoded = DecodeBlob(
                reader.GetBlobBytes(attribute.Value),
                !context && TakesByteArray(reader.GetBlobBytes(ConstructorSignature(reader, attribute.Constructor)))
            )
            if !decoded.IsDefault {
                return decoded
            }
        }
        return default(ImmutableArray[uint8])
    }

    /// Decodes a whole attribute blob: the two-byte prolog (1, 0), then the fixed arguments. A blob shorter than its
    /// prolog, or with another prolog, is not a declaration and gives the default array.
    internal func DecodeBlob(blob []uint8, isArray bool) ImmutableArray[uint8] {
        if blob.Length < 2 || blob[0] != 1 || blob[1] != 0 {
            return default(ImmutableArray[uint8])
        }
        return DecodePayload(blob.Skip(2).ToArray(), isArray)
    }

    /// Decodes the fixed arguments that follow the prolog of a `[Nullable]` or `[NullableContext]` blob: one byte, or a
    /// length-prefixed byte array. Bytes after the fixed arguments (named arguments) are ignored. A payload that is too
    /// short, or a null or oversized array, is not a declaration and gives the default array.
    internal func DecodePayload(payload []uint8, isArray bool) ImmutableArray[uint8] {
        if !isArray {
            return if payload.Length >= 1 {
                ImmutableArray.Create(payload[0])
            } else {
                default(ImmutableArray[uint8])
            }
        }
        if payload.Length < 4 {
            return default(ImmutableArray[uint8])
        }
        let count = BitConverter.ToInt32(payload, 0)
        if count < 0 || count > payload.Length - 4 {
            return default(ImmutableArray[uint8])
        }
        return ImmutableArray.Create(payload, 4, count)
    }

    // The signature blob of an attribute constructor, or the empty handle for a shape this reader does not know.
    private func ConstructorSignature(
        reader MetadataReader,
        constructor EntityHandle
    ) BlobHandle -> MetadataAttributes.ConstructorSignature(reader, constructor)

    /// Tells whether an attribute constructor's first parameter is an array. The signature is the calling convention
    /// byte, the parameter count, the return type (void), then the first parameter's type; each type may be preceded by
    /// custom modifiers (`modreq` or `modopt` with an encoded type handle). A truncated signature takes no array.
    internal func TakesByteArray(signature []uint8) bool {
        var at = 0
        // calling convention, then the parameter count (a compressed integer; zero parameters take no array)
        if signature.Length < 3 {
            return false
        }
        at = 1
        if signature[at] == 0 {
            return false
        }
        at = SkipModifiers(signature, at + CompressedLength(signature[at]))
        // the return type
        if at < 0 {
            return false
        }
        at = SkipModifiers(signature, at + 1)
        return at >= 0 && at < signature.Length && signature[at] == 0x1D
    }

    // Skips the custom modifiers (`modreq` 0x1F, `modopt` 0x20, each with a compressed type handle) that start at an
    // offset. Gives the offset after them, or -1 when the signature ends inside one.
    private func SkipModifiers(signature []uint8, start int32) int32 {
        var at = start
        while at >= 0 && at < signature.Length && (signature[at] == 0x1F || signature[at] == 0x20) {
            at = at + 1
            if at >= signature.Length {
                return -1
            }
            at = at + CompressedLength(signature[at])
        }
        return at
    }

    // The length of a compressed integer from its first byte.
    private func CompressedLength(first uint8) int32 -> if (first & 0x80) == 0 {
        1
    } else if (first & 0xC0) == 0x80 {
        2
    } else {
        4
    }

    // The attribute type is matched by namespace and name, as ADR-0209 section 6 says: the type is never constructed.
    internal func IsAttribute(
        reader MetadataReader,
        attribute CustomAttribute,
        name string
    ) bool -> MetadataAttributes.IsAttribute(reader, attribute, AttributeNamespace, name)
}
