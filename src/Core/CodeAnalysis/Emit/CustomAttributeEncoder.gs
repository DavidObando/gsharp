// <copyright file="CustomAttributeEncoder.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import System
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis
import System.Collections.Generic
import System.Globalization

/// PR-E-12: custom-attribute blob encoder. Owns every helper that writes an
/// ECMA-335 II.23.3 `CustomAttribute` value blob plus the
/// per-attribute orchestration that maps a (cref:BoundAttribute)
/// onto a constructor and named-argument pair.
/// @remarks Methods moved here from (cref:ReflectionMetadataEmitter) in
/// PR-E-12:
///
/// - `EmitBoundAttribute` — entry point for emitting a single bound user attribute (resolves ctor,
/// encodes fixed and named args, attaches the row to the supplied parent).
/// - `EmitUserAttributes` — convenience iterator that filters a symbol's bound attributes by target
/// kind and forwards each match to `EmitBoundAttribute`.
/// - `EmitStringAttribute` — fixed-shape single-string attribute emitter (used by the assembly-level
/// orchestrators on the root).
/// - `EmitIsReadOnlyAttributeOnParameter` — emits a parameter-level `IsReadOnlyAttribute` row using the
/// well-known ctor reference.
/// - `NextParameterHandle` — small helper that returns the next (cref:ParameterHandle) the metadata
/// builder will allocate; lives here because attribute emission is the dominant consumer (it must be
/// threaded into every `AddMethodDefinition` call so the Param-table runs stay monotone — see issue
/// #170).
///
/// Plus the private static blob-encoding helpers:
/// `ResolveAttributeConstructor`, `ArgAssignable`,
/// `NormalizeWellKnownType`, `IsTriviallyConvertible`,
/// `EncodeClrTypeForCtorSig`, `WriteCustomAttributeFixedArg`,
/// `WriteCustomAttributeArrayArg`, `GetSerializedTypeName`,
/// `GetEnumUnderlyingTypeSafe`, `WriteCustomAttributeNamedArg`,
/// `WriteCustomAttributeFieldOrPropertyType`.
///
/// The assembly-level orchestrators
/// (`EmitReferenceAssemblyAttribute`,
/// `EmitAssemblyInteropAttributes`, `EmitDebuggableAttribute`,
/// `EmitNullableContextAttribute`) moved onto
/// (cref:AssemblyAttributeEmitter) in PR-E-13: they are called once
/// each from `EmitCore` and forward into this encoder for the actual
/// blob writes.
internal class CustomAttributeEncoder {
    private let emitCtx EmitContext
    private let wellKnown WellKnownReferences
    private let getTypeReference(Type) -> TypeReferenceHandle
    private let resolvePrimaryCtorToken((StructSymbol) -> EntityHandle)?
    private let resolveDefaultCtorToken((StructSymbol) -> EntityHandle)?
    private let resolveExplicitCtorToken((StructSymbol, ConstructorSymbol) -> EntityHandle)?
    private let getSymbolEmitter(() -> MetadataSymbolEmitter?)?
    private var metadataEncoder MetadataCustomAttributeEncoder?

    init(
        emitCtx EmitContext,
        wellKnown WellKnownReferences,
        getTypeReference(Type) -> TypeReferenceHandle,
        resolvePrimaryCtorToken((StructSymbol) -> EntityHandle)? = nil,
        resolveDefaultCtorToken((StructSymbol) -> EntityHandle)? = nil,
        resolveExplicitCtorToken((StructSymbol, ConstructorSymbol) -> EntityHandle)? = nil,
        getSymbolEmitter(() -> MetadataSymbolEmitter?)? = nil
    ) {
        this.emitCtx = emitCtx ?? throw ArgumentNullException("emitCtx")
        this.wellKnown = wellKnown ?? throw ArgumentNullException("wellKnown")
        this.getTypeReference = getTypeReference ?? throw ArgumentNullException("getTypeReference")
        this.resolvePrimaryCtorToken = resolvePrimaryCtorToken
        this.resolveDefaultCtorToken = resolveDefaultCtorToken
        this.resolveExplicitCtorToken = resolveExplicitCtorToken
        this.getSymbolEmitter = getSymbolEmitter
    }

    /// Returns the lazily initialized handle-backed custom-attribute encoder when a
    /// (cref:MetadataSymbolEmitter) is available, or `null` otherwise (ADR-0209 PR 5).
    internal func TryGetMetadataAttributeEncoder() MetadataCustomAttributeEncoder? {
        if this.metadataEncoder != nil {
            return this.metadataEncoder
        }
        if this.getSymbolEmitter?.Invoke() is not{} symbolEmitter {
            return nil
        }
        let created = MetadataCustomAttributeEncoder(
            this.emitCtx.Metadata,
            this.emitCtx.MetadataRows,
            symbolEmitter,
            this.CompilationAssemblyName(),
            legacyParity: true,
            importContext: this.emitCtx.ImportContext
        )
        this.metadataEncoder = created
        return created
    }

    /// Emits a parameterless custom attribute directly via handle-backed symbols without
    /// `System.Type` or `ConstructorInfo` (ADR-0209 PR 5).
    internal func TryEmitParameterlessAttributeFromSymbols(parent EntityHandle, attributeFullName string) bool {
        if this.TryGetMetadataAttributeEncoder() is {} encoder {
            let _ = encoder.EmitParameterlessAttribute(parent, attributeFullName)
            return true
        }
        return false
    }

    /// Emits a single-string custom attribute directly via handle-backed symbols without
    /// `System.Type` or `ConstructorInfo` (ADR-0209 PR 5).
    internal func TryEmitStringAttributeFromSymbols(parent EntityHandle, attributeFullName string, value string) bool {
        if this.TryGetMetadataAttributeEncoder() is {} encoder {
            let _ = encoder.EmitStringAttribute(parent, attributeFullName, value)
            return true
        }
        return false
    }

    /// Emits a two-string custom attribute directly via handle-backed symbols without
    /// `System.Type` or `ConstructorInfo` (ADR-0209 PR 5).
    internal func TryEmitStringPairAttributeFromSymbols(
        parent EntityHandle,
        attributeFullName string,
        firstValue string,
        secondValue string
    ) bool {
        if this.TryGetMetadataAttributeEncoder() is {} encoder {
            let _ = encoder.EmitStringPairAttribute(parent, attributeFullName, firstValue, secondValue)
            return true
        }
        return false
    }

    /// Emits `System.Diagnostics.DebuggableAttribute(DebuggingModes)` directly via handle-backed
    /// symbols without `System.Type` or `GetNestedType` (ADR-0209 PR 5).
    internal func TryEmitDebuggableAttributeFromSymbols(parent EntityHandle, optimize bool) bool {
        if this.TryGetMetadataAttributeEncoder() is {} encoder {
            let _ = encoder.EmitDebuggableAttribute(parent, optimize)
            return true
        }
        return false
    }

    private enum AttributeConstructorArgumentForm {
        Normal,
        Defaulted,
        ParamsExpanded
    }

    private enum AttributeArgumentConversionKind {
        NotApplicable,
        Exact,
        NullableLift,
        UntypedNullToReferenceArray,
        UntypedNullToObjectArray,
        UntypedNullToOtherReference,
        CovariantArray,
        ObjectFallback
    }

    private data class UserAttributeConstructorCandidate(
        Constructor ConstructorSymbol?,
        Form AttributeConstructorArgumentForm,
        ParamTypes []Type,
        EffectiveArguments []object?,
        Conversions []AttributeArgumentConversionKind
    )

    private data class ImportedAttributeConstructorCandidate(
        Constructor ConstructorInfo,
        Form AttributeConstructorArgumentForm,
        EffectiveArguments []object?,
        Conversions []AttributeArgumentConversionKind
    )

    private data class MetadataAttributeConstructorCandidate(
        Constructor MetadataMethodSymbol,
        Form AttributeConstructorArgumentForm,
        EffectiveArguments []object?,
        Conversions []AttributeArgumentConversionKind,
        Parameters ImmutableArray[MetadataParameter]
    )

    /// Emits a fixed-shape custom attribute whose constructor takes a single
    /// (cref:string) argument, used by assembly-level helpers such as
    /// `EmitReferenceAssemblyAttribute` and the AssemblyInfo emitters.
    func EmitStringAttribute(parent EntityHandle, typeName string, fallbackType Type, value string) {
        let attrType = if this.emitCtx.TryResolveType(typeName, requireExternalVisibility: false, out var resolved) {
            resolved
        } else {
            fallbackType
        }
        let attrTypeRef = this.getTypeReference(attrType)
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig)
            .MethodSignature(isInstanceMethod: true)
            .Parameters(1, (r ReturnTypeEncoder) -> r.Void(), (p ParametersEncoder) -> p.AddParameter().Type().String())
        let ctorRef = this
            .emitCtx
            .MetadataRows
            .AddMemberReference(
                attrTypeRef,
                this.emitCtx.Metadata.GetOrAddString(".ctor"),
                this.emitCtx.Metadata.GetOrAddBlob(ctorSig)
            )
        let valueBlob = BlobBuilder()
        valueBlob.WriteUInt16(0x0001) // Prolog
        valueBlob.WriteSerializedString(value)
        valueBlob.WriteUInt16(0) // NumNamed
        this
            .emitCtx
            .Metadata
            .AddCustomAttribute(
                parent: parent,
                constructor: ctorRef,
                value: this.emitCtx.Metadata.GetOrAddBlob(valueBlob)
            )
    }

    func EmitStringPairAttribute(
        parent EntityHandle,
        typeName string,
        fallbackType Type,
        firstValue string,
        secondValue string
    ) {
        let attrType = if this.emitCtx.TryResolveType(typeName, requireExternalVisibility: false, out var resolved) {
            resolved
        } else {
            fallbackType
        }
        let attrTypeRef = this.getTypeReference(attrType)
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let ctorRef = this
            .emitCtx
            .MetadataRows
            .AddMemberReference(
                attrTypeRef,
                this.emitCtx.Metadata.GetOrAddString(".ctor"),
                this.emitCtx.Metadata.GetOrAddBlob(ctorSig)
            )
        let valueBlob = BlobBuilder()
        valueBlob.WriteUInt16(0x0001) // Prolog
        valueBlob.WriteSerializedString(firstValue)
        valueBlob.WriteSerializedString(secondValue)
        valueBlob.WriteUInt16(0) // NumNamed
        this
            .emitCtx
            .Metadata
            .AddCustomAttribute(
                parent: parent,
                constructor: ctorRef,
                value: this.emitCtx.Metadata.GetOrAddBlob(valueBlob)
            )
    }

    func EmitIsReadOnlyAttributeOnParameter(paramHandle ParameterHandle) {
        let ctorRef = this.wellKnown.GetIsReadOnlyAttributeCtorRef()
        if ctorRef.IsNil {
            return
        }
        let valueBlob = BlobBuilder()
        valueBlob.WriteUInt16(0x0001)
        valueBlob.WriteUInt16(0)
        this
            .emitCtx
            .Metadata
            .AddCustomAttribute(
                parent: paramHandle,
                constructor: ctorRef,
                value: this.emitCtx.Metadata.GetOrAddBlob(valueBlob)
            )
    }

    /// ADR-0101 / issue #799: emits a parameter-level
    /// (cref:System.ParamArrayAttribute) row using the well-known ctor
    /// reference. Stamped on the last (variadic) parameter of every
    /// G#-authored variadic function so the metadata signature is
    /// indistinguishable from a C#-authored `params T[]` method.
    /// @param paramHandle The Param row to attach the attribute to.
    func EmitParamArrayAttributeOnParameter(paramHandle ParameterHandle) {
        let ctorRef = this.wellKnown.GetParamArrayAttributeCtorRef()
        let valueBlob = BlobBuilder()
        valueBlob.WriteUInt16(0x0001)
        valueBlob.WriteUInt16(0)
        this
            .emitCtx
            .Metadata
            .AddCustomAttribute(
                parent: paramHandle,
                constructor: ctorRef,
                value: this.emitCtx.Metadata.GetOrAddBlob(valueBlob)
            )
    }

    /// ADR-0173 / issue #3627: emits
    /// `System.Runtime.CompilerServices.ParamCollectionAttribute` on a
    /// Param row — the C#13 params-collections marker for a variadic
    /// parameter whose carrier is a non-array collection. Silently no-ops
    /// when the attribute type can't be resolved (pre-.NET 9 TFMs).
    /// @param paramHandle The Param row to attach the attribute to.
    func EmitParamCollectionAttributeOnParameter(paramHandle ParameterHandle) {
        let ctorRef = this.wellKnown.GetParamCollectionAttributeCtorRef()
        if ctorRef.IsNil {
            return
        }
        let valueBlob = BlobBuilder()
        valueBlob.WriteUInt16(0x0001)
        valueBlob.WriteUInt16(0)
        this
            .emitCtx
            .Metadata
            .AddCustomAttribute(
                parent: paramHandle,
                constructor: ctorRef,
                value: this.emitCtx.Metadata.GetOrAddBlob(valueBlob)
            )
    }

    /// Issue #1354: emits a per-field
    /// `System.Runtime.CompilerServices.NullableAttribute` on a Field row
    /// when [`type`](paramref) has at least one position that deviates from
    /// the non-null default (i.e. the computed flags array contains a byte other
    /// than (cref:NullableFlagsBuilder.NotAnnotated)). All-non-null
    /// reference fields rely on the enclosing type's `NullableContextAttribute(1)`
    /// instead, matching the compact C#/Roslyn emit shape and keeping round-trip
    /// fidelity (importer reads non-null via the type-chain context walk).
    /// @param fieldHandle The Field row to attach the attribute to.
    /// @param type The field's declared type.
    func EmitNullableAttributeOnField(fieldHandle FieldDefinitionHandle, type TypeSymbol) {
        let flags = NullableFlagsBuilder.Build(type)
        if ShouldEmitPerPositionNullable(flags) {
            this.EmitNullableAttributeOnEntity(fieldHandle, flags)
        }
        // ADR-0172 Phase B: every per-field slot-metadata pass also carries
        // tuple element names when the declared type has any.
        this.EmitTupleElementNamesAttribute(fieldHandle, type)
    }

    /// ADR-0172 Phase B: emits
    /// `System.Runtime.CompilerServices.TupleElementNamesAttribute(string[])`
    /// on a Param / Field / Property row when [`type`](paramref) declares
    /// at least one tuple element name anywhere in its tree (flattened DFS
    /// pre-order, null entries for unnamed positions — the C# encoding).
    /// Silently no-ops when no name exists or the attribute type can't be
    /// resolved (very old TFMs).
    /// @param parent The metadata row to attach the attribute to.
    /// @param type The declared parameter / return / field / property type.
    func EmitTupleElementNamesAttribute(parent EntityHandle, type TypeSymbol) {
        let names = TupleElementNamesBuilder.Build(type)
        if names.IsDefaultOrEmpty {
            return
        }
        let ctorRef = this.wellKnown.GetTupleElementNamesAttributeCtorRef()
        if ctorRef.IsNil {
            return
        }
        let valueBlob = BlobBuilder()
        valueBlob.WriteUInt16(0x0001)
        valueBlob.WriteInt32(names.Length)
        for name in names {
            valueBlob.WriteSerializedString(name)
        }
        valueBlob.WriteUInt16(0)
        this
            .emitCtx
            .Metadata
            .AddCustomAttribute(
                parent: parent,
                constructor: ctorRef,
                value: this.emitCtx.Metadata.GetOrAddBlob(valueBlob)
            )
    }

    /// Issue #1354: emits a per-property
    /// `System.Runtime.CompilerServices.NullableAttribute` on a Property row
    /// under the same "deviates from non-null default" condition as
    /// (cref:EmitNullableAttributeOnField). Properties have no dedicated
    /// return-parameter row, so the attribute lands on the Property row itself
    /// (mirrors `ClrNullability.GetPropertyTypeSymbol`'s read path).
    /// @param propertyHandle The Property row to attach the attribute to.
    /// @param type The property's declared type.
    func EmitNullableAttributeOnProperty(propertyHandle PropertyDefinitionHandle, type TypeSymbol) {
        let flags = NullableFlagsBuilder.Build(type)
        if ShouldEmitPerPositionNullable(flags) {
            this.EmitNullableAttributeOnEntity(propertyHandle, flags)
        }
        // ADR-0172 Phase B: see EmitNullableAttributeOnField.
        this.EmitTupleElementNamesAttribute(propertyHandle, type)
    }

    /// ADR-0186 §8: emits a per-event
    /// `System.Runtime.CompilerServices.NullableAttribute` on an Event row
    /// under the same "deviates from non-null default" condition as
    /// (cref:EmitNullableAttributeOnField). The Event row is where the
    /// import side reads an event's handler nullability
    /// (`MemberLookup.ApplyEventDeclarationNullability` reads
    /// `ClrNullability.ReadNullableFlags` off the event), and it is where
    /// csc writes it; before ADR-0186 step 5 gsc wrote nothing there, so an
    /// event's handler type re-imported through the type-level
    /// `[NullableContext(1)]` as wholly non-null — an `@Oblivious`
    /// event came back non-null, and so did the `string?` in an
    /// `Action[string?]` handler.
    /// @param eventHandle The Event row to attach the attribute to.
    /// @param type The event's declared handler type.
    func EmitNullableAttributeOnEvent(eventHandle EventDefinitionHandle, type TypeSymbol) {
        let flags = NullableFlagsBuilder.Build(type)
        if ShouldEmitPerPositionNullable(flags) {
            this.EmitNullableAttributeOnEntity(eventHandle, flags)
        }
        this.EmitTupleElementNamesAttribute(eventHandle, type)
    }

    /// Issue #4996: emits a `[Nullable]` attribute on a `TypeDef` row for its
    /// base type's type arguments when any position deviates from the enclosing
    /// non-null context.
    /// @param typeHandle The TypeDef row to attach the attribute to.
    /// @param baseType The declared base type, if any.
    func EmitNullableAttributeOnType(typeHandle TypeDefinitionHandle, baseType TypeSymbol?) {
        if baseType == nil {
            return
        }
        let flags = NullableFlagsBuilder.Build(baseType)
        if ShouldEmitRelationshipNullable(baseType, flags) {
            this.EmitNullableAttributeOnEntity(typeHandle, flags)
        }
        this.EmitTupleElementNamesAttribute(typeHandle, baseType)
    }

    /// Issue #4996: emits a `[Nullable]` attribute on an `InterfaceImpl` row
    /// when any position deviates from the enclosing non-null context.
    /// @param interfaceImplHandle The InterfaceImpl row to attach the attribute to.
    /// @param interfaceType The implemented interface type, if any.
    func EmitNullableAttributeOnInterfaceImpl(
        interfaceImplHandle InterfaceImplementationHandle,
        interfaceType TypeSymbol?
    ) {
        if interfaceType == nil {
            return
        }
        let flags = NullableFlagsBuilder.Build(interfaceType)
        if ShouldEmitRelationshipNullable(interfaceType, flags) {
            this.EmitNullableAttributeOnEntity(interfaceImplHandle, flags)
        }
        this.EmitTupleElementNamesAttribute(interfaceImplHandle, interfaceType)
    }

    /// Issue #4996: emits a `[Nullable]` attribute on a
    /// `GenericParamConstraint` row when any position deviates from the
    /// enclosing non-null context.
    /// @param constraintHandle The GenericParamConstraint row to attach the attribute to.
    /// @param constraintType The declared constraint type, if any.
    func EmitNullableAttributeOnGenericParamConstraint(
        constraintHandle GenericParameterConstraintHandle,
        constraintType TypeSymbol?
    ) {
        if constraintType == nil {
            return
        }
        let flags = NullableFlagsBuilder.Build(constraintType)
        if ShouldEmitRelationshipNullable(constraintType, flags) {
            this.EmitNullableAttributeOnEntity(constraintHandle, flags)
        }
        this.EmitTupleElementNamesAttribute(constraintHandle, constraintType)
    }

    /// Issue #4996: emits a `[Nullable]` attribute on a `GenericParam` row for
    /// the type parameter's own nullability (`class?` and unconstrained `T` vs
    /// `class` / `notnull`).
    /// @param paramHandle The GenericParam row to attach the attribute to.
    /// @param tp The declared type-parameter symbol.
    func EmitNullableAttributeOnGenericParam(paramHandle GenericParameterHandle, tp TypeParameterSymbol) {
        if tp.RequiresNullableGenericParamAttribute {
            this.EmitNullableAttributeOnEntity(paramHandle, ImmutableArray.Create(NullableFlagsBuilder.Annotated))
        } else if tp.RequiresNotNullGenericParamAttribute {
            this.EmitNullableAttributeOnEntity(paramHandle, ImmutableArray.Create(NullableFlagsBuilder.NotAnnotated))
        }
    }

    /// Issue #4988: stamps a method signature's nullability exactly as
    /// [`plan`](paramref) decided it — the method-level
    /// `[NullableContext]`, then a `[Nullable]` on each Param row whose
    /// bytes differ from that context. Every MethodDef-minting path calls this,
    /// so whether a position keeps its annotation can no longer depend on which
    /// declaration path produced the method.
    /// @param methodHandle The MethodDef the signature belongs to.
    /// @param plan The signature's plan.
    /// @param returnRow The sequence-0 Param row; required when (cref:MethodNullabilityPlan.ReturnNeedsAttribute).
    /// @param parameterRows The parameter rows, one per (cref:MethodNullabilityPlan.ParameterFlags) entry.
    /// @exception InvalidOperationException The caller did not mint the rows the plan needs. Dropping the
    /// annotation silently is what #4988 was, so a path that forgets the row fails loudly instead.
    func EmitMethodNullability(
        methodHandle MethodDefinitionHandle,
        plan MethodNullabilityPlan,
        returnRow ParameterHandle?,
        parameterRows ImmutableArray[ParameterHandle]
    ) {
        if parameterRows.Length != plan.ParameterFlags.Length {
            throw InvalidOperationException(
                "Invariant violated: a nullability plan for ${plan.ParameterFlags.Length} parameter(s) was applied to ${parameterRows.Length} Param row(s)."
            )
        }
        if plan.ReturnNeedsAttribute && returnRow == nil {
            throw InvalidOperationException(
                "Invariant violated: the return position needs [Nullable] but no sequence-0 Param row was minted for it."
            )
        }
        if plan.ContextByteToEmit is uint8 contextByte {
            this.EmitNullableContextAttributeOnMethod(methodHandle, contextByte)
        }
        if returnRow is {} returnHandle && plan.ReturnNeedsAttribute {
            this.EmitNullableAttributeOnEntity(returnHandle, plan.ReturnFlags)
        }
        for var i = 0; i < parameterRows.Length; i++ {
            if plan.ParameterNeedsAttribute(i) {
                this.EmitNullableAttributeOnEntity(parameterRows[i], plan.ParameterFlags[i])
            }
        }
    }

    private func EmitNullableAttributeOnEntity(parent EntityHandle, flags ImmutableArray[uint8]) {
        if flags.IsDefaultOrEmpty {
            return
        }
        let valueBlob = BlobBuilder()
        valueBlob.WriteUInt16(0x0001)
        var ctorRef EntityHandle
        if flags.Length == 1 {
            ctorRef = this.wellKnown.GetNullableAttributeByteCtorRef()
            if ctorRef.IsNil {
                return
            }
            valueBlob.WriteByte(flags[0])
        } else {
            ctorRef = this.wellKnown.GetNullableAttributeByteArrayCtorRef()
            if ctorRef.IsNil {
                return
            }
            valueBlob.WriteInt32(flags.Length)
            for b in flags {
                valueBlob.WriteByte(b)
            }
        }
        valueBlob.WriteUInt16(0)
        this
            .emitCtx
            .Metadata
            .AddCustomAttribute(
                parent: parent,
                constructor: ctorRef,
                value: this.emitCtx.Metadata.GetOrAddBlob(valueBlob)
            )
    }

    /// Issue #834: emits
    /// `System.Runtime.CompilerServices.NullableContextAttribute()`
    /// on a MethodDef row to declare the method-level default nullability
    /// context (per-position `NullableAttribute` rows only need to cover
    /// positions that deviate from this default).
    /// @param methodHandle The MethodDef row to attach the attribute to.
    /// @param flag The nullability flag (0/1/2).
    func EmitNullableContextAttributeOnMethod(methodHandle MethodDefinitionHandle, flag uint8) {
        let ctorRef = this.wellKnown.GetNullableContextAttributeByteCtorRef()
        if ctorRef.IsNil {
            return
        }
        let valueBlob = BlobBuilder()
        valueBlob.WriteUInt16(0x0001)
        valueBlob.WriteByte(flag)
        valueBlob.WriteUInt16(0)
        this
            .emitCtx
            .Metadata
            .AddCustomAttribute(
                parent: methodHandle,
                constructor: ctorRef,
                value: this.emitCtx.Metadata.GetOrAddBlob(valueBlob)
            )
    }

    /// Issue #1354: emits
    /// `System.Runtime.CompilerServices.NullableContextAttribute()`
    /// on a TypeDef row to declare the type-level default nullability context.
    /// This is the linchpin of gsc→gsc round-trip: the metadata importer's
    /// `ReadNullableFlags` fallback walks the `DeclaringType` chain, so a
    /// non-null reference field/property emitted with no per-position
    /// `[NullableAttribute]` is re-read as non-null only when this type-level
    /// context is present (otherwise, post-#1354, the absence would read as
    /// nullable). Mirrors what C#/Roslyn emits on every nullable-aware type.
    /// @param typeHandle The TypeDef row to attach the attribute to.
    /// @param flag The nullability flag (0/1/2).
    func EmitNullableContextAttributeOnType(typeHandle TypeDefinitionHandle, flag uint8) {
        let ctorRef = this.wellKnown.GetNullableContextAttributeByteCtorRef()
        if ctorRef.IsNil {
            return
        }
        let valueBlob = BlobBuilder()
        valueBlob.WriteUInt16(0x0001)
        valueBlob.WriteByte(flag)
        valueBlob.WriteUInt16(0)
        this
            .emitCtx
            .Metadata
            .AddCustomAttribute(
                parent: typeHandle,
                constructor: ctorRef,
                value: this.emitCtx.Metadata.GetOrAddBlob(valueBlob)
            )
    }

    /// Phase 3 of #141 / ADR-0047 §3: emits a `CustomAttribute` row for
    /// every bound user annotation on [`symbol`](paramref) whose target
    /// matches [`filter`](paramref). Resolves the attribute type to a
    /// CLR (cref:Type), picks a constructor matching the supplied
    /// positional argument arity / element types, writes the ECMA-335 II.23.3
    /// value blob (prolog `0x0001`, fixed args, named-arg count, named
    /// args), and attaches it to [`parent`](paramref).
    /// Attributes whose CLR type can't be resolved or whose ctor cannot be
    /// matched are silently skipped — the binder owns user-facing diagnostics.
    /// @remarks Pseudo-custom attributes (`@DllImport`, `@LibraryImport`,
    /// `@StructLayout`, `@FieldOffset`) are always skipped — they
    /// are written into dedicated metadata-table rows (ImplMap,
    /// ClassLayout, FieldLayout) by other emit paths, and duplicating them
    /// as `CustomAttribute` rows would create a misleading reflection
    /// view (see (cref:KnownAttributes.IsPseudoCustomAttribute)).
    /// @param parent The metadata entity (TypeDef / MethodDef / ...) to attach the attribute to.
    /// @param symbol The symbol carrying the bound annotation list.
    /// @param filter Only attributes whose (cref:BoundAttribute.Target) equals this kind are emitted.
    func EmitUserAttributes(parent EntityHandle, symbol Symbol, filter AttributeTargetKind) {
        let attributes = if symbol is FieldSymbol sourceField {
            KnownAttributes.GetFieldMarshallingAttributes(sourceField)
        } else {
            symbol.Attributes
        }
        if attributes.IsDefaultOrEmpty {
            return
        }
        var marshal MarshalAsMetadata? = nil
        if filter == AttributeTargetKind.Field && symbol is FieldSymbol field {
            marshal = (field.OriginalDefinition ?? field).MarshalAsMetadata
        } else if filter == AttributeTargetKind.Field && symbol is GlobalVariableSymbol global {
            marshal = global.MarshalAsMetadata
        } else if filter == AttributeTargetKind.Field && symbol is EnumMemberSymbol member {
            marshal = member.MarshalAsMetadata
        } else if filter == AttributeTargetKind.Param && symbol is ParameterSymbol parameter {
            marshal = parameter.MarshalAsMetadata
        } else if filter == AttributeTargetKind.Return && symbol is FunctionSymbol function {
            marshal = function.ReturnMarshalAsMetadata
        } else if filter == AttributeTargetKind.Return && symbol is DelegateTypeSymbol delegateType {
            marshal = delegateType.ReturnMarshalAsMetadata
        }
        if marshal != nil {
            this.EmitMarshalDescriptor(parent, marshal, KnownAttributes.FindMarshalAs(attributes))
        }
        for attr in attributes {
            if attr.Target != filter {
                continue
            }
            if KnownAttributes.IsPseudoCustomAttribute(attr) {
                continue
            }
            this.EmitBoundAttribute(parent, attr)
        }
    }

    internal func EmitMarshalDescriptor(parent EntityHandle, metadata MarshalAsMetadata) ->
    this.EmitMarshalDescriptor(parent, metadata, nil)

    internal func EmitMarshalDescriptor(parent EntityHandle, metadata MarshalAsMetadata, attribute BoundAttribute?) {
        let marshalType = KnownAttributes.GetMarshallingNamedArgument(attribute, "MarshalType") as string
        let marshalTypeRef = KnownAttributes.GetMarshallingNamedArgument(attribute, "MarshalTypeRef")
        let safeArrayType = KnownAttributes.GetMarshallingNamedArgument(attribute, "SafeArrayUserDefinedSubType")
        let cookie = KnownAttributes.GetMarshallingNamedArgument(attribute, "MarshalCookie") as string
        let iid = KnownAttributes.GetMarshallingNamedArgument(attribute, "IidParameterIndex")
        let blob = BlobBuilder()
        blob.WriteBytes(
            metadata.EncodeFieldMarshalBlob(
                marshalType ?? this.GetMarshallingTypeName(marshalTypeRef),
                this.GetMarshallingTypeName(safeArrayType),
                cookie,
                if iid != nil {
                    Convert.ToInt32(iid)
                } else {
                    default(int32?)
                }
            )
        )
        this.emitCtx.Metadata.AddMarshallingDescriptor(parent, this.emitCtx.Metadata.GetOrAddBlob(blob))
    }

    /// Variant of (cref:EmitUserAttributes) that skips any attribute
    /// matching [`excludePredicate`](paramref). Used historically by
    /// the P/Invoke emitter (ADR-0086 / issue #727) to elide the
    /// `@DllImport` attribute itself; the universal pseudo-custom
    /// filter on (cref:EmitUserAttributes) now covers
    /// `@DllImport`, `@LibraryImport`, `@StructLayout`, and
    /// `@FieldOffset` automatically, so this overload is retained
    /// only for callers that need additional, narrower exclusion logic.
    /// @param parent The metadata entity (TypeDef / MethodDef / ...) to attach the attributes to.
    /// @param symbol The symbol carrying the bound annotation list.
    /// @param filter Only attributes whose (cref:BoundAttribute.Target) equals this kind are considered.
    /// @param excludePredicate Attributes for which this predicate returns `true` are skipped.
    func EmitUserAttributesExcept(
        parent EntityHandle,
        symbol Symbol,
        filter AttributeTargetKind,
        excludePredicate((BoundAttribute) -> bool)?
    ) {
        if symbol?.Attributes.IsDefaultOrEmpty != false {
            return
        }
        for attr in symbol.Attributes {
            if attr.Target != filter {
                continue
            }
            if KnownAttributes.IsPseudoCustomAttribute(attr) {
                continue
            }
            if excludePredicate != nil && excludePredicate(attr) {
                continue
            }
            this.EmitBoundAttribute(parent, attr)
        }
    }

    /// Returns the next (cref:ParameterHandle) that will be assigned by
    /// the next call to (cref:MetadataBuilder.AddParameter). Issue #170:
    /// every `AddMethodDefinition` call must thread this value into its
    /// `parameterList` argument so the Param table's per-method runs stay
    /// monotone — methods that emit no parameter rows must share the same
    /// "next" handle, and methods that emit N rows anchor the run that follows.
    func NextParameterHandle() ParameterHandle -> MetadataTokens.ParameterHandle(
        this.emitCtx.Metadata.GetRowCount(TableIndex.Param) + 1
    )

    func EmitBoundAttribute(parent EntityHandle, attr BoundAttribute) {
        // Issue #1921: a same-compilation user class deriving from
        // System.Attribute (accepted by GS0200 via
        // StructSymbol.DerivesFromSystemAttribute) has no ClrType until
        // emitted — the CLR-reflection path below can't resolve its
        // constructor. Mirror that path symbolically instead so a plain
        // `@Note("x")` on a user `NoteAttribute` round-trips into a real
        // CustomAttribute row the same way a BCL attribute does.
        if attr.AttributeType is StructSymbol userAttrType &&
            !MetadataTypeSymbolQueries.IsImportedAggregate(userAttrType) {
            this.EmitUserBoundAttribute(parent, userAttrType, attr)
            return
        }
        if MetadataSymbolEmitter.TryGetHandleBackedDefinition(
            attr.AttributeType,
            out var attrDef,
            out var attrTypeArgs
        ) {
            this.EmitMetadataBoundAttribute(parent, attrDef, attrTypeArgs, attr)
            return
        }
        let clrType Type? = MetadataTypeSymbolQueries.GetLegacyClrTypeOrNull(attr.AttributeType)
        if clrType == nil {
            return
        }
        // Type.FullName is null for a constructed generic whose type argument
        // has no full name of its own -- reachable via the C#11-style generic
        // attribute application in DeclarationBinder.Attributes.cs. That is a
        // resolve FAILURE, not a reason to skip the attribute: TryResolveType
        // already returned false for a null name (its first statement is an
        // IsNullOrEmpty check) and the emit continued against the raw CLR type.
        // Returning here instead silently dropped the CustomAttribute row.
        let fullName string? = clrType.FullName
        let resolved = if this.emitCtx.References.OwnsType(clrType) {
            clrType
        } else if fullName != nil &&
            this.emitCtx.TryResolveType(fullName, requireExternalVisibility: false, out var mapped) {
            mapped
        } else {
            clrType
        }
        let ctor ConstructorInfo? = ResolveAttributeConstructor(
            resolved,
            attr,
            out var effective,
            out var memberArguments
        )
        if ctor == nil {
            // Issue #4097: "no candidate matched" is the right ANSWER for this
            // program; treating it as "nothing to emit" was the bug. Dropping
            // the row here compiled clean, IL-verified and ran, and the
            // annotation the author wrote was simply absent from the metadata.
            // That silence is how issue #4073's `Type[]` half stayed invisible.
            EmitDiagnosticException.ThrowAttributeConstructorNotFound(
                attr.Syntax,
                attr.AttributeType.Name,
                DescribeArgumentList(attr.PositionalArguments)
            )
        }
        let ctorParams = ctor!!.GetParameters()
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            ctorParams.Length,
            (r ReturnTypeEncoder) -> r.Void(),
            (ps ParametersEncoder) -> {
                for p in ctorParams {
                    this.EncodeClrTypeForCtorSig(ps.AddParameter().Type(), p.ParameterType)
                }
            }
        )
        let attrTypeRef = this.getTypeReference(resolved)
        let ctorRef = this
            .emitCtx
            .MetadataRows
            .AddMemberReference(
                attrTypeRef,
                this.emitCtx.Metadata.GetOrAddString(".ctor"),
                this.emitCtx.Metadata.GetOrAddBlob(ctorSig)
            )
        let valueBlob = BlobBuilder()
        valueBlob.WriteUInt16(0x0001)
        for var i = 0; i < ctorParams.Length; i++ {
            // Normalize to the executing runtime's Type so the reference-equality
            // checks in the value-blob writer succeed even when the attribute was
            // resolved through a MetadataLoadContext (e.g. third-party packages).
            let writeType = NormalizeWellKnownType(ctorParams[i].ParameterType)
            WriteCustomAttributeFixedArg(valueBlob, writeType!!, effective[i])
        }
        valueBlob.WriteUInt16(uint16(memberArguments.Length))
        for arg in memberArguments {
            WriteCustomAttributeNamedArg(valueBlob, resolved, arg)
        }
        this
            .emitCtx
            .Metadata
            .AddCustomAttribute(
                parent: parent,
                constructor: ctorRef,
                value: this.emitCtx.Metadata.GetOrAddBlob(valueBlob)
            )
    }

    private func EmitMetadataBoundAttribute(
        parent EntityHandle,
        attributeDef MetadataTypeSymbol,
        attributeTypeArgs ImmutableArray[TypeSymbol],
        attr BoundAttribute
    ) {
        let encoder = this.GetOrCreateMetadataAttributeEncoder(attributeDef.Module.Set)
        let imageSet = attributeDef.Module.Set
        let importContext = this.emitCtx.ImportContext ??
            CompilationImportContext(imageSet, this.CompilationAssemblyName())
        ValidateUniqueNamedConstructorArguments(attr)
        let resolvedNamed = ValidateAndResolveMetadataNamedArguments(encoder, imageSet, importContext, attr)
        let ctor = TryResolveMetadataAttributeConstructor(
            encoder,
            imageSet,
            importContext,
            attributeDef,
            attributeTypeArgs,
            attr,
            out var effectiveArgs,
            out var duplicateNamedArgument,
            out var positionalConflict,
            out var isAmbiguous,
            out var unsupportedParameter
        )
        if ctor == nil {
            if isAmbiguous {
                EmitDiagnosticException.Throw(
                    attr.Syntax,
                    "Ambiguous constructor for attribute '${attr.AttributeType.Name}': more than one 'init(...)' overload accepts the given arguments. Add an explicit conversion or change the argument types to disambiguate."
                )
            }
            if duplicateNamedArgument != nil {
                EmitDiagnosticException.ThrowDiagnostic(
                    duplicateNamedArgument.Syntax ?? attr.Syntax,
                    DiagnosticDescriptors.DuplicateNamedArgument,
                    duplicateNamedArgument.Name
                )
            }
            if positionalConflict != nil {
                EmitDiagnosticException.ThrowDiagnostic(
                    positionalConflict.Syntax ?? attr.Syntax,
                    DiagnosticDescriptors.NamedArgumentAlsoSpecifiedPositionally,
                    positionalConflict.Name,
                    positionalConflict.Name
                )
            }
            if unsupportedParameter is {} offendingParameter {
                EmitDiagnosticException.ThrowDiagnostic(
                    attr.Syntax,
                    DiagnosticDescriptors.AttributeConstructorParameterInvalidType,
                    offendingParameter.Name,
                    offendingParameter.Type.Name
                )
            }
            EmitDiagnosticException.ThrowAttributeConstructorNotFound(
                attr.Syntax,
                attr.AttributeType.Name,
                DescribeArgumentList(attr.PositionalArguments)
            )
        }
        let normalizedFixed = [effectiveArgs.Length]object?
        for var i = 0; i < effectiveArgs.Length; i++ {
            normalizedFixed[i] = NormalizeMetadataAttributeArgumentValue(imageSet, importContext, effectiveArgs[i])
        }
        let _ = encoder.EmitCustomAttribute(parent, ctor!!, attr.AttributeType, normalizedFixed, resolvedNamed)
    }

    private func NormalizeMetadataAttributeArgumentValue(
        imageSet ReferenceImageSet,
        importContext CompilationImportContext,
        value object?
    ) object? {
        if value is BoundAttributeArgument arg {
            let normalizedType = NormalizeLegacyEnumTypeForMetadata(imageSet, importContext, arg.Type)
            let normalizedValue = NormalizeMetadataAttributeArgumentValue(imageSet, importContext, arg.Value)
            if object.ReferenceEquals(normalizedType, arg.Type) && object.ReferenceEquals(normalizedValue, arg.Value) {
                return arg
            }
            return BoundAttributeArgument(arg.Name, normalizedValue, normalizedType, arg.Syntax, arg.IsMemberAssignment)
        }
        if value is []object? objArray {
            var changed = false
            let copy = [objArray.Length]object?
            for var i = 0; i < objArray.Length; i++ {
                let normalizedItem = NormalizeMetadataAttributeArgumentValue(imageSet, importContext, objArray[i])
                copy[i] = normalizedItem
                if !object.ReferenceEquals(normalizedItem, objArray[i]) {
                    changed = true
                }
            }
            return if changed {
                copy
            } else {
                objArray
            }
        }
        return value
    }

    private func NormalizeLegacyEnumTypeForMetadata(
        imageSet ReferenceImageSet,
        importContext CompilationImportContext,
        type TypeSymbol
    ) TypeSymbol {
        let core = MetadataModifiers.Strip(type.UnwrapAnyNullability())
        if core is ImportedTypeSymbol imp && imp.Type.IsEnumSafe() {
            if TryResolveMetadataTypeFromClr(imageSet, imp.Type) is {} mdEnum {
                return mdEnum
            }
        }
        if TryGetMetadataArrayElementType(core, out var elemType) {
            let normalizedElem = NormalizeLegacyEnumTypeForMetadata(imageSet, importContext, elemType!!)
            if !object.ReferenceEquals(normalizedElem, elemType) {
                return importContext.GetArray(normalizedElem)
            }
        }
        return type
    }

    private func TryResolveMetadataTypeFromClr(imageSet ReferenceImageSet, clrType Type) MetadataTypeSymbol? {
        let fullName = clrType.FullName
        if string.IsNullOrEmpty(fullName) {
            return nil
        }
        let asmName = clrType.Assembly.GetName().Name
        if !string.IsNullOrEmpty(asmName) &&
            imageSet.TryResolveNameInAssembly(asmName, fullName) is {} byAsm &&
            imageSet.GetTypeSymbol(byAsm) is {} mdByAsm &&
            ReflectionMetadataEmitter.MetadataDefinitionMatchesReflectionDefinition(mdByAsm, clrType) {
            return mdByAsm
        }
        if imageSet.TryResolveName(fullName) is {} byName &&
            imageSet.GetTypeSymbol(byName) is {} mdByName &&
            ReflectionMetadataEmitter.MetadataDefinitionMatchesReflectionDefinition(mdByName, clrType) {
            return mdByName
        }
        return nil
    }

    private func GetOrCreateMetadataAttributeEncoder(fallbackSet ReferenceImageSet) MetadataCustomAttributeEncoder {
        if this.TryGetMetadataAttributeEncoder() is {} existing {
            return existing
        }
        let fallbackEmitter = MetadataSymbolEmitter(
            this.emitCtx.Metadata,
            this.emitCtx.MetadataRows,
            MetadataTokenCache(),
            fallbackSet,
            legacyModifierParity: true
        )
        let created = MetadataCustomAttributeEncoder(
            this.emitCtx.Metadata,
            this.emitCtx.MetadataRows,
            fallbackEmitter,
            this.CompilationAssemblyName(),
            legacyParity: true,
            importContext: this.emitCtx.ImportContext
        )
        this.metadataEncoder = created
        return created
    }

    private func ValidateAndResolveMetadataNamedArguments(
        encoder MetadataCustomAttributeEncoder,
        imageSet ReferenceImageSet,
        importContext CompilationImportContext,
        attribute BoundAttribute
    ) ImmutableArray[(IsProperty bool, Name string, Type TypeSymbol, Value object?)] {
        if attribute.NamedArguments.IsDefaultOrEmpty {
            return ImmutableArray[(IsProperty bool, Name string, Type TypeSymbol, Value object?)].Empty
        }
        let seenMemberNames = HashSet[string](StringComparer.Ordinal)
        let builder = ImmutableArray.CreateBuilder[(IsProperty bool, Name string, Type TypeSymbol, Value object?)](
            attribute.NamedArguments.Length
        )
        for memberArgument in attribute.NamedArguments {
            let memberName = Invariant.Required(
                memberArgument.Name,
                "a named attribute member argument has a name",
                expression: "memberArgument.Name"
            )
            if !encoder.TryResolveImportedNamedMember(
                attribute.AttributeType,
                memberName,
                out var memberType,
                out var isProperty,
                out var metadataName
            ) {
                EmitDiagnosticException.ThrowDiagnostic(
                    memberArgument.Syntax ?? attribute.Syntax,
                    DiagnosticDescriptors.AttributeNamedArgumentNotFound,
                    memberArgument.Name,
                    attribute.AttributeType.Name
                )
            }
            if !seenMemberNames.Add(metadataName!!) {
                EmitDiagnosticException.ThrowDiagnostic(
                    memberArgument.Syntax ?? attribute.Syntax,
                    DiagnosticDescriptors.DuplicateNamedArgument,
                    memberName
                )
            }
            if !encoder.IsValidAttributeMemberType(memberType) {
                EmitDiagnosticException.ThrowDiagnostic(
                    memberArgument.Syntax ?? attribute.Syntax,
                    DiagnosticDescriptors.AttributeNamedMemberInvalidType,
                    memberArgument.Name,
                    memberType!!.Name
                )
            }
            if !IsMetadataNamedMemberArgumentAssignable(
                encoder,
                imageSet,
                importContext,
                memberArgument,
                memberType!!,
                out var normalizedMemberValue
            ) {
                EmitDiagnosticException.ThrowDiagnostic(
                    memberArgument.Syntax ?? attribute.Syntax,
                    DiagnosticDescriptors.AttributeNamedArgumentTypeMismatch,
                    memberArgument.Name,
                    memberArgument.Type.Name,
                    memberType!!.Name
                )
            }
            builder.Add(
                (
                    isProperty,
                    metadataName!!,
                    memberType!!,
                    NormalizeMetadataAttributeArgumentValue(imageSet, importContext, normalizedMemberValue)
                )
            )
        }
        return builder.MoveToImmutable()
    }

    private func IsMetadataNamedMemberArgumentAssignable(
        encoder MetadataCustomAttributeEncoder,
        imageSet ReferenceImageSet,
        importContext CompilationImportContext,
        memberArgument BoundAttributeArgument,
        memberType TypeSymbol,
        out effectiveValue object?
    ) bool {
        effectiveValue = memberArgument
        if ClassifyMetadataAttributeArgumentConversion(
            encoder,
            imageSet,
            importContext,
            memberArgument.Value,
            memberType,
            memberArgument.Type
        ) != AttributeArgumentConversionKind.NotApplicable {
            return true
        }
        if memberArgument.Value is not{} value {
            return false
        }
        let unwrappedArg = MetadataModifiers.Strip(memberArgument.Type.UnwrapAnyNullability())
        let unwrappedTarget = MetadataModifiers.Strip(memberType.UnwrapAnyNullability())
        if encoder.IsEnumType(unwrappedArg) ||
            EmitMetadataHelpers.IsEnumType(unwrappedArg) ||
            encoder.IsEnumType(unwrappedTarget) ||
            EmitMetadataHelpers.IsEnumType(unwrappedTarget) {
            return false
        }
        let argSpecial = MetadataTypeSubstitution.TryGetSpecialType(imageSet, unwrappedArg)
        let targetSpecial = MetadataTypeSubstitution.TryGetSpecialType(imageSet, unwrappedTarget)
        if !MetadataSymbolEmitter.TryGetSpecialTypeFullName(argSpecial, out var sourceFullName) ||
            !MetadataSymbolEmitter.TryGetSpecialTypeFullName(targetSpecial, out var targetFullName) ||
            !NumericWideningLattice.IsNumericPrimitive(sourceFullName) ||
            !NumericWideningLattice.IsNumericPrimitive(targetFullName) {
            return false
        }
        if NumericWideningLattice.IsWidening(sourceFullName, targetFullName) {
            return true
        }
        if TryGetBuiltInNumericTypeSymbol(targetSpecial) is {} targetSymbol &&
            ExpressionBinder.TryAdaptIntegerLiteral(value, targetSymbol, out var adapted) {
            effectiveValue = adapted
            return true
        }
        return false
    }

    private func TryGetBuiltInNumericTypeSymbol(special SpecialType) TypeSymbol? -> switch special {
        case SpecialType.SByte: TypeSymbol.Int8
        case SpecialType.Byte: TypeSymbol.UInt8
        case SpecialType.Int16: TypeSymbol.Int16
        case SpecialType.UInt16: TypeSymbol.UInt16
        case SpecialType.Int32: TypeSymbol.Int32
        case SpecialType.UInt32: TypeSymbol.UInt32
        case SpecialType.Int64: TypeSymbol.Int64
        case SpecialType.UInt64: TypeSymbol.UInt64
        case SpecialType.Single: TypeSymbol.Float32
        case SpecialType.Double: TypeSymbol.Float64
        case SpecialType.Char: TypeSymbol.Char
        default: default(TypeSymbol?)
    }

    private func TryResolveMetadataAttributeConstructor(
        encoder MetadataCustomAttributeEncoder,
        imageSet ReferenceImageSet,
        importContext CompilationImportContext,
        attributeDef MetadataTypeSymbol,
        attributeTypeArgs ImmutableArray[TypeSymbol],
        attribute BoundAttribute,
        out effectiveArguments []object?,
        out duplicateNamedArgument BoundAttributeArgument?,
        out positionalConflict BoundAttributeArgument?,
        out isAmbiguous bool,
        out unsupportedParameter MetadataParameter?
    ) MetadataMethodSymbol? {
        effectiveArguments = Array.Empty[object?]()
        duplicateNamedArgument = nil
        positionalConflict = nil
        isAmbiguous = false
        unsupportedParameter = nil
        var sawProjectableCandidate = false
        let candidates = List[MetadataAttributeConstructorCandidate]()
        for method in attributeDef.Methods {
            if method.Name != ".ctor" ||
                (method.Flags & MethodAttributes.Static) != 0 ||
                (method.Flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public {
                continue
            }
            let signature = if !attributeTypeArgs.IsDefaultOrEmpty {
                MetadataTypeSubstitution.SubstituteMethodSignature(
                    imageSet,
                    method,
                    attributeTypeArgs,
                    context: importContext
                )
            } else {
                method.Signature
            }
            let parameters = signature.Parameters
            var invalidParameter MetadataParameter? = nil
            for p in parameters {
                if !encoder.IsValidAttributeMemberType(p.Type) {
                    invalidParameter = p
                    break
                }
            }
            for desiredForm in Enum.GetValues[AttributeConstructorArgumentForm]() {
                if !TryMapMetadataAttributeConstructorArguments(
                    encoder,
                    imageSet,
                    importContext,
                    parameters,
                    attribute.PositionalArguments,
                    desiredForm,
                    out var candidateArguments,
                    out var candidateConversions,
                    out var duplicate,
                    out var conflict,
                    out var isSlotMatch
                ) {
                    duplicateNamedArgument ??= duplicate
                    positionalConflict ??= conflict
                    if isSlotMatch {
                        if invalidParameter == nil {
                            sawProjectableCandidate = true
                        } else {
                            unsupportedParameter ??= invalidParameter
                        }
                    }
                    continue
                }
                if invalidParameter == nil {
                    sawProjectableCandidate = true
                }
                candidates.Add(
                    MetadataAttributeConstructorCandidate(
                        method,
                        desiredForm,
                        candidateArguments,
                        candidateConversions,
                        parameters
                    )
                )
                break
            }
        }
        if candidates.Count == 0 {
            if sawProjectableCandidate {
                unsupportedParameter = nil
            }
            return nil
        }
        unsupportedParameter = nil
        var bestIndex = -1
        for var i = 0; i < candidates.Count; i++ {
            var beatsAll = true
            for var j = 0; j < candidates.Count; j++ {
                if i == j {
                    continue
                }
                if !IsBetterAttributeConstructorCandidate(
                    candidates[i].Conversions,
                    candidates[i].Form,
                    candidates[i].EffectiveArguments.Length,
                    candidates[j].Conversions,
                    candidates[j].Form,
                    candidates[j].EffectiveArguments.Length
                ) {
                    beatsAll = false
                    break
                }
            }
            if beatsAll {
                bestIndex = i
                break
            }
        }
        if bestIndex < 0 {
            isAmbiguous = true
            return nil
        }
        let winner = candidates[bestIndex]
        for p in winner.Parameters {
            if !encoder.IsValidAttributeMemberType(p.Type) {
                unsupportedParameter = p
                return nil
            }
        }
        effectiveArguments = winner.EffectiveArguments
        return winner.Constructor
    }

    private func TryMapMetadataAttributeConstructorArguments(
        encoder MetadataCustomAttributeEncoder,
        imageSet ReferenceImageSet,
        importContext CompilationImportContext,
        parameters ImmutableArray[MetadataParameter],
        arguments ImmutableArray[BoundAttributeArgument],
        desiredForm AttributeConstructorArgumentForm,
        out effective []object?,
        out conversions []AttributeArgumentConversionKind,
        out duplicateNamedArgument BoundAttributeArgument?,
        out positionalConflict BoundAttributeArgument?,
        out isSlotMatch bool
    ) bool {
        effective = Array.Empty[object?]()
        conversions = Array.Empty[AttributeArgumentConversionKind]()
        duplicateNamedArgument = nil
        positionalConflict = nil
        isSlotMatch = false
        let expanded = desiredForm == AttributeConstructorArgumentForm.ParamsExpanded
        let hasParams = !parameters.IsEmpty &&
            parameters[parameters.Length - 1].IsParams &&
            TryGetMetadataArrayElementType(parameters[parameters.Length - 1].Type, out _)
        let fixedCount = if expanded && hasParams {
            parameters.Length - 1
        } else {
            parameters.Length
        }
        if expanded && !hasParams {
            return false
        }
        if !expanded && arguments.Length > parameters.Length {
            return false
        }
        let slots = [parameters.Length]object?
        let filled = [parameters.Length]bool
        let expandedTail = List[BoundAttributeArgument]()
        let slotIndices = [arguments.Length]int32
        let parameterNames = [parameters.Length]string
        let parameterIndexes = Dictionary[string, int32](StringComparer.Ordinal)
        for var i = 0; i < parameters.Length; i++ {
            parameterNames[i] = parameters[i].Name
            parameterIndexes[parameters[i].Name] = i
        }
        for var i = 0; i < parameters.Length; i++ {
            parameterIndexes.TryAdd(
                SyntaxFacts.GetEmittedIdentifier(parameters[i].Name, IdentifierNameContext.Parameter, parameterNames),
                i
            )
        }
        var sawOutOfPositionName = false
        for var sourceIndex = 0; sourceIndex < arguments.Length; sourceIndex++ {
            let argument = arguments[sourceIndex]
            var parameterIndex = sourceIndex
            if argument.Name is {} sourceName {
                parameterIndex = if parameterIndexes.TryGetValue(sourceName, out var matchedIndex) {
                    matchedIndex
                } else {
                    -1
                }
                sawOutOfPositionName |= parameterIndex != sourceIndex
            } else {
                if sawOutOfPositionName {
                    return false
                }
                if expanded && sourceIndex >= fixedCount {
                    slotIndices[sourceIndex] = -1 - expandedTail.Count
                    expandedTail.Add(argument)
                    continue
                }
            }
            if parameterIndex < 0 || (expanded && parameterIndex == parameters.Length - 1) {
                return false
            }
            if parameterIndex >= parameters.Length {
                positionalConflict = argument
                return false
            }
            if filled[parameterIndex] {
                if argument.Name != nil && (slots[parameterIndex] is BoundAttributeArgument and {Name: not nil}) {
                    duplicateNamedArgument = argument
                } else {
                    positionalConflict = argument
                }
                return false
            }
            slots[parameterIndex] = argument
            filled[parameterIndex] = true
            slotIndices[sourceIndex] = parameterIndex
        }
        var usedDefault = false
        for var i = 0; i < fixedCount; i++ {
            if !filled[i] {
                if !TryGetMetadataOptionalDefault(parameters[i], out var fallback) {
                    return false
                }
                usedDefault = true
                slots[i] = fallback
                filled[i] = true
            }
        }
        if !expanded {
            for var i = fixedCount; i < parameters.Length; i++ {
                if !filled[i] {
                    return false
                }
            }
            if (desiredForm == AttributeConstructorArgumentForm.Normal && usedDefault) ||
                (desiredForm == AttributeConstructorArgumentForm.Defaulted && !usedDefault) {
                return false
            }
        }
        isSlotMatch = true
        let slotConversions = [parameters.Length]AttributeArgumentConversionKind
        for var i = 0; i < fixedCount; i++ {
            if slots[i] is not BoundAttributeArgument supplied {
                continue
            }
            let conversion = ClassifyMetadataAttributeArgumentConversion(
                encoder,
                imageSet,
                importContext,
                supplied.Value,
                parameters[i].Type,
                supplied.Type
            )
            if conversion == AttributeArgumentConversionKind.NotApplicable {
                return false
            }
            slotConversions[i] = conversion
        }
        let argumentConversions = [arguments.Length]AttributeArgumentConversionKind
        if !expanded {
            for var sourceIndex = 0; sourceIndex < arguments.Length; sourceIndex++ {
                argumentConversions[sourceIndex] = slotConversions[slotIndices[sourceIndex]]
            }
            effective = slots
            conversions = argumentConversions
            return true
        }
        if !TryGetMetadataArrayElementType(parameters[parameters.Length - 1].Type, out var elementType) {
            return false
        }
        let tail = [expandedTail.Count]object?
        let tailConversions = [expandedTail.Count]AttributeArgumentConversionKind
        for var i = 0; i < expandedTail.Count; i++ {
            let argument = expandedTail[i]
            let conversion = ClassifyMetadataAttributeArgumentConversion(
                encoder,
                imageSet,
                importContext,
                argument.Value,
                elementType!!,
                argument.Type
            )
            if conversion == AttributeArgumentConversionKind.NotApplicable {
                return false
            }
            tail[i] = argument
            tailConversions[i] = conversion
        }
        for var sourceIndex = 0; sourceIndex < arguments.Length; sourceIndex++ {
            let slotIndex = slotIndices[sourceIndex]
            argumentConversions[sourceIndex] = if slotIndex >= 0 {
                slotConversions[slotIndex]
            } else {
                tailConversions[-1 - slotIndex]
            }
        }
        let result = [parameters.Length]object?
        for var i = 0; i < fixedCount; i++ {
            result[i] = slots[i]
        }
        result[parameters.Length - 1] = tail
        effective = result
        conversions = argumentConversions
        return true
    }

    private func TryGetMetadataOptionalDefault(parameter MetadataParameter, out value object?) bool {
        value = nil
        if !parameter.IsOptional {
            return false
        }
        if parameter.IsNullDefault {
            value = nil
            return true
        }
        if !parameter.HasDefaultValue {
            return false
        }
        let raw = parameter.RawDefaultValue
        if raw == DBNull.Value || raw == Missing.Value {
            return false
        }
        value = raw
        return true
    }

    private func TryGetMetadataArrayElementType(type TypeSymbol?, out elementType TypeSymbol?) bool {
        elementType = nil
        if type == nil {
            return false
        }
        let core = MetadataModifiers.Strip(type.UnwrapAnyNullability())
        switch core {
            case mdArr is MetadataArrayTypeSymbol when mdArr.IsVector {
                elementType = mdArr.ElementType
                return true
            }
            case slice is SliceTypeSymbol {
                elementType = slice.ElementType
                return true
            }
            case arr is ArrayTypeSymbol {
                elementType = arr.ElementType
                return true
            }
            default {
                return false
            }
        }
    }

    private func ClassifyMetadataAttributeArgumentConversion(
        encoder MetadataCustomAttributeEncoder,
        imageSet ReferenceImageSet,
        importContext CompilationImportContext,
        value object?,
        paramType TypeSymbol,
        argumentType TypeSymbol?
    ) AttributeArgumentConversionKind {
        let unwrappedParam = MetadataModifiers.Strip(paramType.UnwrapAnyNullability())
        let paramSpecial = MetadataTypeSubstitution.TryGetSpecialType(imageSet, unwrappedParam)
        let unwrappedArg = if argumentType != nil {
            MetadataModifiers.Strip(argumentType.UnwrapAnyNullability())
        } else {
            default(TypeSymbol?)
        }
        let argIsTyped = unwrappedArg != nil && unwrappedArg != TypeSymbol.Null
        let argIsObject = argIsTyped &&
            MetadataTypeSubstitution.TryGetSpecialType(imageSet, unwrappedArg!!) == SpecialType.Object

        // 1. Target is System.Object: prefer Exact when argument is declared object, else ObjectFallback.
        if paramSpecial == SpecialType.Object {
            if !IsValidMetadataBoxedAttributeValue(encoder, imageSet, value, argumentType) {
                return AttributeArgumentConversionKind.NotApplicable
            }
            if value == nil && !argIsTyped {
                return AttributeArgumentConversionKind.UntypedNullToOtherReference
            }
            return if argIsObject {
                AttributeArgumentConversionKind.Exact
            } else {
                AttributeArgumentConversionKind.ObjectFallback
            }
        }

        // Declared object (`cast[object]("x")`) must never match a narrower parameter type.
        if argIsObject {
            return AttributeArgumentConversionKind.NotApplicable
        }
        let paramIsValueType = IsMetadataValueTypeForAttribute(imageSet, unwrappedParam)
        if argumentType?.IsStatedNullable == true && paramIsValueType {
            return AttributeArgumentConversionKind.NotApplicable
        }

        // 2. Null arguments: distinguish typed nil (`cast[string?](nil)`) from untyped `nil`.
        if value == nil {
            if paramIsValueType {
                return AttributeArgumentConversionKind.NotApplicable
            }
            if argIsTyped {
                if MetadataTypesMatchForAttribute(imageSet, importContext, unwrappedParam, unwrappedArg!!) {
                    return AttributeArgumentConversionKind.Exact
                }
                if TryGetMetadataArrayElementType(unwrappedParam, out var nullParamElem) &&
                    MetadataTypeSubstitution.TryGetSpecialType(imageSet, nullParamElem!!) == SpecialType.Object &&
                    TryGetMetadataArrayElementType(unwrappedArg!!, out var nullArgElem) &&
                    !IsMetadataValueTypeForAttribute(imageSet, nullArgElem!!) {
                    return AttributeArgumentConversionKind.CovariantArray
                }
                return AttributeArgumentConversionKind.NotApplicable
            }
            if TryGetMetadataArrayElementType(unwrappedParam, out var untypedNullElem) {
                let elemSpecial = MetadataTypeSubstitution.TryGetSpecialType(imageSet, untypedNullElem!!)
                return if elemSpecial == SpecialType.Object {
                    AttributeArgumentConversionKind.UntypedNullToObjectArray
                } else {
                    AttributeArgumentConversionKind.UntypedNullToReferenceArray
                }
            }
            if paramSpecial == SpecialType.String || IsMetadataSystemType(unwrappedParam) {
                return AttributeArgumentConversionKind.UntypedNullToOtherReference
            }
            return AttributeArgumentConversionKind.NotApplicable
        }

        // 3. Enum identity (validate declared enum type before inspecting boxed numeric values).
        let paramIsEnum = encoder.TryGetEnumUnderlyingType(unwrappedParam, out var enumUnderlying)
        let argIsEnum = argIsTyped &&
            (encoder.IsEnumType(unwrappedArg!!) || EmitMetadataHelpers.IsEnumType(unwrappedArg))
        if argIsTyped {
            if paramIsEnum != argIsEnum {
                return AttributeArgumentConversionKind.NotApplicable
            }
            if paramIsEnum {
                return if MetadataTypesMatchForAttribute(imageSet, importContext, unwrappedParam, unwrappedArg!!) {
                    AttributeArgumentConversionKind.Exact
                } else {
                    AttributeArgumentConversionKind.NotApplicable
                }
            }
        } else if paramIsEnum {
            return if IsExactPrimitiveMatch(
                MetadataTypeSubstitution.TryGetSpecialType(imageSet, enumUnderlying!!),
                value
            ) {
                AttributeArgumentConversionKind.Exact
            } else {
                AttributeArgumentConversionKind.NotApplicable
            }
        }

        // 4. Array parameters: validate declared array element type (including covariance to object[])
        //    and read elements via System.Array so typed value-type arrays (`int32[]`) work.
        if TryGetMetadataArrayElementType(unwrappedParam, out var paramElem) {
            if value is not System.Array rawArray {
                return AttributeArgumentConversionKind.NotApplicable
            }
            let unwrappedParamElem = MetadataModifiers.Strip(paramElem!!.UnwrapAnyNullability())
            let paramElemIsObject = MetadataTypeSubstitution.TryGetSpecialType(imageSet, unwrappedParamElem) ==
            SpecialType.Object
            var arrayConversion = AttributeArgumentConversionKind.Exact
            if argIsTyped {
                if !TryGetMetadataArrayElementType(unwrappedArg!!, out var argElem) {
                    return AttributeArgumentConversionKind.NotApplicable
                }
                let unwrappedArgElem = MetadataModifiers.Strip(argElem!!.UnwrapAnyNullability())
                if paramElemIsObject {
                    if MetadataTypeSubstitution.TryGetSpecialType(imageSet, unwrappedArgElem) == SpecialType.Object {
                        arrayConversion = AttributeArgumentConversionKind.Exact
                    } else if !IsMetadataValueTypeForAttribute(imageSet, unwrappedArgElem) {
                        arrayConversion = AttributeArgumentConversionKind.CovariantArray
                    } else {
                        return AttributeArgumentConversionKind.NotApplicable
                    }
                } else if !MetadataTypesMatchForAttribute(
                    imageSet,
                    importContext,
                    unwrappedParamElem,
                    unwrappedArgElem
                ) {
                    return AttributeArgumentConversionKind.NotApplicable
                }
            } else if paramElemIsObject {
                let runtimeElem = rawArray.GetType().GetElementType()
                if runtimeElem != nil && !runtimeElem.IsSameAs(typeof(object)) {
                    if runtimeElem.IsValueType {
                        return AttributeArgumentConversionKind.NotApplicable
                    }
                    arrayConversion = AttributeArgumentConversionKind.CovariantArray
                }
            }
            for var i = 0; i < rawArray.Length; i++ {
                let item = rawArray.GetValue(i)
                let inner = if item is BoundAttributeArgument argItem {
                    ClassifyMetadataAttributeArgumentConversion(
                        encoder,
                        imageSet,
                        importContext,
                        argItem.Value,
                        unwrappedParamElem,
                        argItem.Type
                    )
                } else {
                    ClassifyMetadataAttributeArgumentConversion(
                        encoder,
                        imageSet,
                        importContext,
                        item,
                        unwrappedParamElem,
                        nil
                    )
                }
                if inner == AttributeArgumentConversionKind.NotApplicable {
                    return AttributeArgumentConversionKind.NotApplicable
                }
            }
            return arrayConversion
        }

        // 5. System.Type parameter.
        if IsMetadataSystemType(unwrappedParam) {
            if argIsTyped &&
                !IsMetadataSystemType(unwrappedArg!!) &&
                !EmitMetadataHelpers.IsAuthenticatedBclSystemType(unwrappedArg) {
                return AttributeArgumentConversionKind.NotApplicable
            }
            return if value is TypeSymbol || value is Type {
                AttributeArgumentConversionKind.Exact
            } else {
                AttributeArgumentConversionKind.NotApplicable
            }
        }

        // 6. Primitive & string parameters: declared type must match when present.
        if argIsTyped && MetadataTypeSubstitution.TryGetSpecialType(imageSet, unwrappedArg!!) != paramSpecial {
            return AttributeArgumentConversionKind.NotApplicable
        }
        return if IsExactPrimitiveMatch(paramSpecial, value) {
            AttributeArgumentConversionKind.Exact
        } else {
            AttributeArgumentConversionKind.NotApplicable
        }
    }

    private func IsValidMetadataBoxedAttributeValue(
        encoder MetadataCustomAttributeEncoder,
        imageSet ReferenceImageSet,
        value object?,
        argumentType TypeSymbol?
    ) bool {
        if value is BoundAttributeArgument nestedArg {
            return IsValidMetadataBoxedAttributeValue(encoder, imageSet, nestedArg.Value, nestedArg.Type)
        }
        if value == nil {
            return true
        }
        if value is bool or
            char or
            int8 or
            uint8 or
            int16 or
            uint16 or
            int32 or
            uint32 or
            int64 or
            uint64 or
            float32 or
            float64 or
            string or
            TypeSymbol or
            Type or
            Enum {
            return true
        }
        if value is System.Array rawArray {
            if argumentType != nil {
                let unwrappedArg = MetadataModifiers.Strip(argumentType.UnwrapAnyNullability())
                if TryGetMetadataArrayElementType(unwrappedArg, out var elemType) &&
                    !encoder.IsValidAttributeMemberScalarType(elemType) {
                    return false
                }
            }
            for var i = 0; i < rawArray.Length; i++ {
                let item = rawArray.GetValue(i)
                let itemOk = if item is BoundAttributeArgument argItem {
                    IsValidMetadataBoxedAttributeValue(encoder, imageSet, argItem.Value, argItem.Type)
                } else {
                    IsValidMetadataBoxedAttributeValue(encoder, imageSet, item, nil)
                }
                if !itemOk {
                    return false
                }
            }
            return true
        }
        return false
    }

    private func IsMetadataValueTypeForAttribute(imageSet ReferenceImageSet, type TypeSymbol) bool {
        let stripped = MetadataModifiers.Strip(type)
        if MetadataSymbolEmitter.IsHandleBackedValueType(stripped) {
            return true
        }
        if stripped is EnumSymbol || (stripped is StructSymbol s && !s.IsClass) {
            return true
        }
        let special = MetadataTypeSubstitution.TryGetSpecialType(imageSet, stripped)
        return switch special {
            case SpecialType.Boolean or
                SpecialType.Char or
                SpecialType.SByte or
                SpecialType.Byte or
                SpecialType.Int16 or
                SpecialType.UInt16 or
                SpecialType.Int32 or
                SpecialType.UInt32 or
                SpecialType.Int64 or
                SpecialType.UInt64 or
                SpecialType.Single or
                SpecialType.Double or
                SpecialType.IntPtr or
                SpecialType.UIntPtr or
                SpecialType.Decimal: true
            default: EmitMetadataHelpers.IsImportedOrBuiltInValueType(stripped)
        }
    }

    private func MetadataTypesMatchForAttribute(
        imageSet ReferenceImageSet,
        importContext CompilationImportContext,
        expected TypeSymbol,
        actual TypeSymbol
    ) bool {
        let a = MetadataModifiers.Strip(expected.UnwrapAnyNullability())
        let b = MetadataModifiers.Strip(actual.UnwrapAnyNullability())
        if object.ReferenceEquals(a, b) {
            return true
        }
        let specialA = MetadataTypeSubstitution.TryGetSpecialType(imageSet, a)
        let specialB = MetadataTypeSubstitution.TryGetSpecialType(imageSet, b)
        if specialA != SpecialType.None && specialA == specialB {
            return true
        }
        if (IsMetadataSystemType(a) || EmitMetadataHelpers.IsAuthenticatedBclSystemType(a)) &&
            (IsMetadataSystemType(b) || EmitMetadataHelpers.IsAuthenticatedBclSystemType(b)) {
            return true
        }
        if TryGetMetadataArrayElementType(a, out var elemA) && TryGetMetadataArrayElementType(b, out var elemB) {
            return MetadataTypesMatchForAttribute(imageSet, importContext, elemA!!, elemB!!)
        }
        if MetadataSymbolEmitter.IsHandleBackedImportedType(a) &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(b, out var clrB) {
            return ReflectionMetadataEmitter.MetadataMatchesReflectionType(a, clrB)
        }
        if MetadataSymbolEmitter.IsHandleBackedImportedType(b) &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(a, out var clrA) {
            return ReflectionMetadataEmitter.MetadataMatchesReflectionType(b, clrA)
        }
        return MetadataAssignability.AreStructurallyEqual(imageSet, a, b, importContext)
    }

    private func IsExactPrimitiveMatch(special SpecialType, value object?) bool -> switch special {
        case SpecialType.Boolean: value is bool
        case SpecialType.Char: value is char
        case SpecialType.SByte: value is int8
        case SpecialType.Byte: value is uint8
        case SpecialType.Int16: value is int16
        case SpecialType.UInt16: value is uint16
        case SpecialType.Int32: value is int32
        case SpecialType.UInt32: value is uint32
        case SpecialType.Int64: value is int64
        case SpecialType.UInt64: value is uint64
        case SpecialType.Single: value is float32
        case SpecialType.Double: value is float64
        case SpecialType.String: value is string
        default: false
    }

    /// Issue #1921: emits a `CustomAttribute` row for an attribute whose
    /// resolved type is a same-compilation (cref:StructSymbol) (no
    /// `ClrType` yet — it hasn't been emitted). Selects the
    /// primary or an explicit constructor by exact arity against
    /// [`attr`](paramref)'s positional arguments (the same "match the
    /// constructor shape" step (cref:ResolveAttributeConstructor) does
    /// for CLR types, minus params-array expansion, which no G# constructor
    /// declaration can express) and writes the fixed-argument blob using each
    /// parameter's own (always-primitive-or-string, hence already-resolved)
    /// `TypeSymbol.ClrType`.
    /// @remarks Issue #4798: named (property/field) arguments are resolved
    /// across [`attributeType`](paramref)'s source and imported base
    /// hierarchy by (cref:TryResolveUserNamedMember), validated by
    /// (cref:ValidateUserNamedAttributeMembers) (requiring a most-derived
    /// public writable instance field or non-indexer property with a valid
    /// ECMA-335 custom-attribute member type and an assignable constant
    /// argument), and encoded after `NumNamed` by
    /// (cref:WriteUserCustomAttributeNamedArg) using `0x53` (`FIELD`) and
    /// `0x54` (`PROPERTY`) entries.
    private func EmitUserBoundAttribute(parent EntityHandle, attributeType StructSymbol, attr BoundAttribute) {
        if !this.TryResolveUserAttributeConstructor(
            attributeType,
            attr,
            out var ctorToken,
            out var paramTypes,
            out var effectiveArguments,
            out var unsupportedParameter
        ) {
            // Issue #4097: both failure modes used to drop the row silently.
            // They are genuinely different and must not share one message. An
            // invalid PARAMETER type means the attribute DECLARATION is
            // ill-formed — measured: every shape that reaches here is one csc
            // rejects as CS0181 — so the arguments are not what to talk about
            // (GS0584). Anything else means no constructor accepts what was
            // written (GS0583).
            if unsupportedParameter is {} offending {
                EmitDiagnosticException.ThrowAttributeConstructorParameterTypeNotSupported(
                    attr.Syntax,
                    offending.Name,
                    attributeType.Name,
                    offending.Type?.Name ?? "?"
                )
            }
            EmitDiagnosticException.ThrowAttributeConstructorNotFound(
                attr.Syntax,
                attributeType.Name,
                DescribeArgumentList(attr.PositionalArguments)
            )
        }
        let valueBlob = BlobBuilder()
        valueBlob.WriteUInt16(0x0001) // Prolog
        for var i = 0; i < paramTypes!!.Length; i++ {
            let writeType = NormalizeWellKnownType(paramTypes!![i])
            WriteCustomAttributeFixedArg(valueBlob, writeType!!, effectiveArguments!![i])
        }
        valueBlob.WriteUInt16(uint16(attr.NamedArguments.Length))
        for arg in attr.NamedArguments {
            this.WriteUserCustomAttributeNamedArg(valueBlob, attributeType, arg)
        }
        this
            .emitCtx
            .Metadata
            .AddCustomAttribute(
                parent: parent,
                constructor: ctorToken,
                value: this.emitCtx.Metadata.GetOrAddBlob(valueBlob)
            )
    }

    /// Selects the primary or an explicit constructor of [`attributeType`](paramref)
    /// whose arity matches [`attr`](paramref)'s positional argument count
    /// AND whose parameter types actually accept the supplied argument values
    /// (the same (cref:ArgAssignable) check (cref:ResolveAttributeConstructor)
    /// uses for CLR-imported attribute types), returning the already-correct
    /// emit-ready (cref:EntityHandle) for it (a bare `MethodDef`,
    /// or — for a constructed generic attribute type — a `MemberRef`
    /// parented at the constructed TypeSpec; both cases are handled by the
    /// injected resolver delegates, the same ones used for `newobj` against a
    /// user constructor). Returns `false` when no arity match
    /// exists or a parameter's type has no (cref:TypeSymbol.ClrType)
    /// (an as-yet-unemitted user type used as an attribute constructor
    /// parameter — unsupported, same as the CLR path bailing out when it
    /// can't resolve a parameter type). Throws (cref:EmitDiagnosticException)
    /// (surfaced as GS9998) when two or more same-arity explicit constructors
    /// both accept the supplied arguments — overload resolution has no way to
    /// silently guess which one the user meant (issue #1921 code review).
    private func TryResolveUserAttributeConstructor(
        attributeType StructSymbol,
        attr BoundAttribute,
        out ctorToken EntityHandle,
        @NotNullWhen(true) out paramTypes []?Type,
        @NotNullWhen(true) out effectiveArguments []?object?,
        out unsupportedParameter ParameterSymbol?
    ) bool {
        let argCount = attr.PositionalArguments.Length
        ctorToken = default(EntityHandle)
        paramTypes = nil
        effectiveArguments = nil
        unsupportedParameter = nil
        ValidateUniqueNamedConstructorArguments(attr)
        ValidateUserNamedAttributeMembers(this, attributeType, attr)
        let winner = FindUserAttributeConstructor(
            attributeType,
            attr,
            this.resolvePrimaryCtorToken != nil,
            this.resolveExplicitCtorToken != nil,
            out var ambiguous,
            out var positionalConflict,
            out unsupportedParameter
        )
        if ambiguous {
            EmitDiagnosticException.Throw(
                attr.Syntax,
                "Ambiguous constructor for attribute '${attributeType.Name}': more than one 'init(...)' overload accepts the given arguments. Add an explicit conversion or change the argument types to disambiguate."
            )
        }
        if winner != nil {
            ctorToken = if winner.Constructor == nil ||
                (winner.Constructor.IsSynthesizedFromPrimaryConstructor && this.resolvePrimaryCtorToken != nil) {
                this.resolvePrimaryCtorToken!!(attributeType)
            } else {
                this.resolveExplicitCtorToken!!(attributeType, winner.Constructor)
            }
            paramTypes = winner.ParamTypes
            effectiveArguments = winner.EffectiveArguments
            return true
        }
        if positionalConflict != nil {
            EmitDiagnosticException.ThrowDiagnostic(
                positionalConflict.Syntax ?? attr.Syntax,
                DiagnosticDescriptors.NamedArgumentAlsoSpecifiedPositionally,
                positionalConflict.Name,
                positionalConflict.Name
            )
        }
        if argCount == 0 && this.resolveDefaultCtorToken != nil {
            try {
                ctorToken = this.resolveDefaultCtorToken(attributeType)
            } catch (InvalidOperationException) {
                // No emitted default ctor (e.g. an attribute class declared
                // with only explicit `init(...)` constructors) — nothing
                // else to try for a zero-arg application.
                return false
            }
            paramTypes = Array.Empty[Type]()
            effectiveArguments = Array.Empty[object?]()
            return true
        }
        paramTypes = nil
        effectiveArguments = nil
        return false
    }

    private func EncodeClrTypeForCtorSig(enc SignatureTypeEncoder, t Type) {
        if t.IsSameAs(typeof(bool)) {
            enc.Boolean()
        } else if t.IsSameAs(typeof(char)) {
            enc.Char()
        } else if t.IsSameAs(typeof(int8)) {
            enc.SByte()
        } else if t.IsSameAs(typeof(uint8)) {
            enc.Byte()
        } else if t.IsSameAs(typeof(int16)) {
            enc.Int16()
        } else if t.IsSameAs(typeof(uint16)) {
            enc.UInt16()
        } else if t.IsSameAs(typeof(int32)) {
            enc.Int32()
        } else if t.IsSameAs(typeof(uint32)) {
            enc.UInt32()
        } else if t.IsSameAs(typeof(int64)) {
            enc.Int64()
        } else if t.IsSameAs(typeof(uint64)) {
            enc.UInt64()
        } else if t.IsSameAs(typeof(float32)) {
            enc.Single()
        } else if t.IsSameAs(typeof(float64)) {
            enc.Double()
        } else if t.IsSameAs(typeof(string)) {
            enc.String()
        } else if t.IsSameAs(typeof(object)) {
            enc.Object()
        } else if t.IsEnum {
            // Issue #3892: this is the METHOD SIGNATURE of the attribute's
            // `.ctor` MemberRef, not the custom-attribute VALUE blob. ECMA-335
            // II.23.3 says the *value* of an enum-typed fixed argument is
            // serialised as its underlying type — that rule is applied by
            // WriteCustomAttributeFixedArg below and is correct there. It does
            // NOT apply to the signature: II.23.2.12 requires the parameter to
            // be encoded as VALUETYPE <TypeRef to the enum>. Substituting the
            // underlying type here produced `AttributeUsageAttribute..ctor(Int32)`,
            // a MemberRef the runtime cannot resolve — so any type carrying such
            // an attribute threw MissingMethodException the moment reflection
            // touched it (xunit discovery enumerating GetExportedTypes()).
            enc.Type(this.getTypeReference(t), isValueType: true)
        } else if t.IsArray && t.GetArrayRank() == 1 {
            // ECMA-335 II.23.2.12: SZARRAY element-type for a single-dimensional array parameter.
            this.EncodeClrTypeForCtorSig(enc.SZArray(), t.GetElementType()!!)
        } else if t.IsSameAs(typeof(Type)) {
            // System.Type parameter: encoded as a CLASS type reference in the ctor signature.
            enc.Type(this.getTypeReference(typeof(Type)), isValueType: false)
        } else {
            // Fallback: encode as object so the signature is still well-formed.
            enc.Object()
        }
    }

    private func WriteCustomAttributeFixedArg(bb BlobBuilder, paramType Type, value object?) {
        var value = value
        while value is BoundAttributeArgument{Value: BoundAttributeArgument innerArgument} {
            value = innerArgument
        }
        if value is BoundAttributeArgument argument {
            let unwrappedArgumentType = UnwrapAttributeReferenceNullability(argument.Type) ?? argument.Type
            if paramType.IsSameAs(typeof(object)) &&
                EmitMetadataHelpers.IsEnumType(unwrappedArgumentType) &&
                TryGetAttributeParameterWriteType(unwrappedArgumentType, out var enumType) {
                // A boxed enum's tag names the enum, not its integer payload.
                bb.WriteByte(0x55)
                bb.WriteSerializedString(this.GetSerializedTypeName(unwrappedArgumentType))
                this.WriteCustomAttributeFixedArg(bb, enumType, argument.Value)
                return
            }
            let arrayElement TypeSymbol? = GetOneDimensionalArrayElementType(argument.Type)
            if paramType.IsSameAs(typeof(object)) &&
                EmitMetadataHelpers.IsEnumType(arrayElement) &&
                TryGetAttributeParameterWriteType(arrayElement, out var elementWriteType) {
                // The array's runtime container stores integers, but its boxed
                // metadata tag must retain the source enum element identity.
                bb.WriteByte(0x1D)
                bb.WriteByte(0x55)
                bb.WriteSerializedString(this.GetSerializedTypeName(arrayElement!!))
                this.WriteCustomAttributeArrayArg(bb, elementWriteType, argument.Value)
                return
            }
            if paramType.IsSameAs(typeof(object)) &&
                arrayElement != nil &&
                TryGetAttributeParameterWriteType(argument.Type, out var arrayWriteType) &&
                arrayWriteType.IsArray &&
                arrayWriteType.GetArrayRank() == 1 {
                // A widened runtime container still carries the source array
                // type in the wrapper (for example Type[] stored as object[]
                // because it contains a same-compilation TypeSymbol).
                WriteCustomAttributeFieldOrPropertyType(bb, arrayWriteType)
                this.WriteCustomAttributeFixedArg(bb, arrayWriteType, argument.Value)
                return
            }
            if paramType.IsSameAs(typeof(object)) &&
                argument.Value == nil &&
                TryGetAttributeEffectiveClrType(unwrappedArgumentType, out var scalarNullClr) &&
                NormalizeWellKnownType(scalarNullClr) is {} normalizedScalarNull &&
                normalizedScalarNull.IsSameAs(typeof(Type)) {
                WriteCustomAttributeFieldOrPropertyType(bb, typeof(Type))
                this.WriteCustomAttributeFixedArg(bb, typeof(Type), nil)
                return
            }
            value = argument.Value
        }
        if paramType.IsEnum {
            WriteCustomAttributeFixedArg(bb, GetEnumUnderlyingTypeSafe(paramType), value)
            return
        }
        if paramType.IsSameAs(typeof(bool)) {
            bb.WriteByte(
                if object.Equals(value, true) {
                    uint8(1)
                } else {
                    uint8(0)
                }
            )
        } else if paramType.IsSameAs(typeof(char)) {
            let charValue = Convert.ToUInt16(value, CultureInfo.InvariantCulture)
            bb.WriteByte(uint8(charValue))
            bb.WriteByte(uint8((int32(charValue) >> 8)))
        } else if paramType.IsSameAs(typeof(int8)) {
            bb.WriteSByte(Convert.ToSByte(value))
        } else if paramType.IsSameAs(typeof(uint8)) {
            bb.WriteByte(Convert.ToByte(value))
        } else if paramType.IsSameAs(typeof(int16)) {
            bb.WriteInt16(Convert.ToInt16(value))
        } else if paramType.IsSameAs(typeof(uint16)) {
            bb.WriteUInt16(Convert.ToUInt16(value))
        } else if paramType.IsSameAs(typeof(int32)) {
            bb.WriteInt32(Convert.ToInt32(value))
        } else if paramType.IsSameAs(typeof(uint32)) {
            bb.WriteUInt32(Convert.ToUInt32(value))
        } else if paramType.IsSameAs(typeof(int64)) {
            bb.WriteInt64(Convert.ToInt64(value))
        } else if paramType.IsSameAs(typeof(uint64)) {
            bb.WriteUInt64(Convert.ToUInt64(value))
        } else if paramType.IsSameAs(typeof(float32)) {
            bb.WriteSingle(
                if value is char charSingle {
                    float32(uint16(charSingle))
                } else {
                    Convert.ToSingle(value)
                }
            )
        } else if paramType.IsSameAs(typeof(float64)) {
            bb.WriteDouble(
                if value is char charDouble {
                    float64(uint16(charDouble))
                } else {
                    Convert.ToDouble(value)
                }
            )
        } else if paramType.IsSameAs(typeof(string)) {
            bb.WriteSerializedString(cast[string?](value))
        } else if paramType.IsSameAs(typeof(Type)) {
            // ECMA-335 II.23.3: a System.Type argument is encoded as a
            // SerString carrying the canonical type-name. A null Type
            // serialises as the SerString null marker (0xFF).
            bb.WriteSerializedString(
                switch value {
                    case t is Type: GetSerializedTypeName(t)
                    case symbol is TypeSymbol: this.GetSerializedTypeName(symbol)
                    default: default(string?)
                }
            )
        } else if paramType.IsArray && paramType.GetArrayRank() == 1 {
            WriteCustomAttributeArrayArg(bb, paramType.GetElementType()!!, value)
        } else if paramType.IsSameAs(typeof(object)) {
            // ECMA-335 II.23.3: boxed object argument carries the
            // FieldOrPropType tag of the runtime type then the value.
            if value == nil {
                // Null object: encode as STRING null marker per common practice.
                WriteCustomAttributeFieldOrPropertyType(bb, typeof(string))
                bb.WriteSerializedString(nil)
            } else {
                let runtimeType = if (value is Type or TypeSymbol) {
                    typeof(Type)
                } else {
                    value.GetType()
                }
                WriteCustomAttributeFieldOrPropertyType(bb, runtimeType)
                WriteCustomAttributeFixedArg(bb, runtimeType, value)
            }
        } else {
            // Fallback: serialise as string round-trip (best-effort).
            bb.WriteSerializedString(value?.ToString())
        }
    }

    private func WriteCustomAttributeArrayArg(bb BlobBuilder, elementType Type, value object?) {
        // ECMA-335 II.23.3: an SZARRAY argument is encoded as an Int32 length
        // (or 0xFFFFFFFF for a null array) followed by length elements of
        // FixedArg(elementType).
        if value == nil {
            bb.WriteUInt32(0xFFFFFFFFu)
            return
        }
        let array = cast[Array](value)
        bb.WriteInt32(array.Length)
        for var i = 0; i < array.Length; i++ {
            WriteCustomAttributeFixedArg(bb, elementType, array.GetValue(i))
        }
    }

    /// Issue #4073: writes the assembly-qualified name of a SYMBOLIC
    /// `typeof` argument, recursing through every structural position so a
    /// constructed generic names its real arguments.
    /// @remarks This used to be one line — the type's own metadata name plus the
    /// assembly under compilation — which is correct for a scalar
    /// same-compilation type and wrong for everything else. A constructed
    /// generic's DEFINITION usually lives in a referenced assembly while its
    /// arguments live here, so a single trailing assembly name cannot describe
    /// it; and the definition needs its arity suffix and an argument list, which
    /// a constructed (cref:StructSymbol) could not supply because it
    /// carries its arguments on `TypeArguments` and leaves
    /// `TypeParameters` empty (so the suffix computed to zero and
    /// `typeof(MyBox[Status])` serialised as the unresolvable
    /// `P.MyBox`).
    ///
    /// The shape is ECMA-335 I.8.5.2 / (cref:Type.AssemblyQualifiedName):
    /// `Ns.Def`N[[argAqn],[argAqn]], DefAssembly`, with array and
    /// `Nullable` wrappers attaching to the NAME while the assembly stays
    /// the wrapped part's (respectively the core library's).
    /// @param type The symbolic type to serialise.
    /// @returns The assembly-qualified name.
    internal func GetSerializedTypeName(type TypeSymbol) string {
        let (name, assembly) = this.GetSerializedTypeParts(type)
        return name + ", " + assembly
    }

    /// Resolves a marshalling descriptor type name.
    /// @param value The attribute type value.
    /// @returns The serialized type name, or null.
    internal func GetMarshallingTypeName(value object?) string? {
        if value is TypeSymbol symbol {
            let (name, assembly) = this.GetSerializedTypeParts(symbol)
            if assembly == this.CompilationAssemblyName() {
                return name
            }
            return name + ", " + assembly
        }
        if value is Type clrType {
            return GetSerializedTypeName(clrType)
        }
        return nil
    }

    /// Splits a symbolic type's serialised form into its name and its declaring
    /// assembly, so a wrapper (array, `Nullable`) can attach to the name
    /// without disturbing the assembly, and a generic instantiation can qualify
    /// each argument independently.
    /// @param type The symbolic type.
    /// @returns The name part and the assembly part.
    private func GetSerializedTypeParts(type TypeSymbol)(Name string, Assembly string) {
        if type.TryGetValueNullableUnderlying(out var valueUnderlying) {
            return this.BuildNullableParts(valueUnderlying)
        }
        if type.TryGetReferenceNullableUnderlying(out var referenceUnderlying) {
            return this.GetSerializedTypeParts(referenceUnderlying)
        }
        switch type {
            case _ is MapTypeSymbol or
                _ is TupleTypeSymbol or
                _ is FunctionTypeSymbol or
                _ is ChannelTypeSymbol or
                _ is SequenceTypeSymbol or
                _ is AsyncSequenceTypeSymbol when this.TryGetStructuralTypeParts(type, out var structuralParts) {
                return structuralParts
            }
            case slice is SliceTypeSymbol {
                return AppendNameSuffix(this.GetSerializedTypeParts(slice.ElementType), "[]")
            }
            case array is ArrayTypeSymbol {
                return AppendNameSuffix(this.GetSerializedTypeParts(array.ElementType), "[]")
            }
            case rectangular is RectangularArrayTypeSymbol {
                return AppendNameSuffix(
                    this.GetSerializedTypeParts(rectangular.ElementType),
                    "[" + String(',', Math.Max(rectangular.Rank - 1, 0)) + "]"
                )
            }
            case modified is MetadataModifiedTypeSymbol {
                return this.GetSerializedTypeParts(modified.Unmodified)
            }
            case mdArray is MetadataArrayTypeSymbol {
                return AppendNameSuffix(
                    this.GetSerializedTypeParts(mdArray.ElementType),
                    if mdArray.IsVector {
                        "[]"
                    } else {
                        "[*]"
                    }
                )
            }
            case ptr is PointerTypeSymbol {
                return AppendNameSuffix(this.GetSerializedTypeParts(ptr.PointeeType), "*")
            }
            case mdType is MetadataTypeSymbol {
                return (mdType.FullName, mdType.Module.Identity.ToString())
            }
            case constructedMeta is ConstructedMetadataTypeSymbol {
                return (
                    constructedMeta.Definition.FullName + this.BuildArgumentList(constructedMeta.TypeArguments),
                    constructedMeta.Definition.Module.Identity.ToString()
                )
            }
            case ImportedTypeSymbol{OpenDefinition: {} openDefinition} imported when !imported
                .TypeArguments
                .IsDefaultOrEmpty {
                return (
                    (openDefinition.FullName ?? openDefinition.Name) + this.BuildArgumentList(imported.TypeArguments),
                    openDefinition.Assembly.FullName ??
                        openDefinition.Assembly.GetName().Name ??
                        this.CompilationAssemblyName()
                )
            }
            case structType is StructSymbol when EmitMetadataHelpers.IsSameCompilationUserAggregate(structType) &&
                (!structType.EnclosingTypeArguments.IsDefaultOrEmpty || !structType.TypeArguments.IsDefaultOrEmpty) {
                return (
                    GetMetadataTypeName(structType.Definition!!) +
                        this.BuildArgumentList(Flatten(structType.EnclosingTypeArguments, structType.TypeArguments)),
                    this.CompilationAssemblyName()
                )
            }
            case interfaceType is InterfaceSymbol when EmitMetadataHelpers.IsSameCompilationUserAggregate(
                interfaceType
            ) &&
                (
                    !interfaceType.EnclosingTypeArguments.IsDefaultOrEmpty ||
                        !interfaceType.TypeArguments.IsDefaultOrEmpty
                ) {
                return (
                    GetMetadataTypeName(interfaceType.Definition ?? interfaceType) +
                        this.BuildArgumentList(
                            Flatten(interfaceType.EnclosingTypeArguments, interfaceType.TypeArguments)
                        ),
                    this.CompilationAssemblyName()
                )
            }
            case delegateType is DelegateTypeSymbol when EmitMetadataHelpers.IsSameCompilationUserAggregate(
                delegateType
            ) &&
                !delegateType.TypeArguments.IsDefaultOrEmpty {
                return (
                    GetMetadataTypeName(delegateType.Definition ?? delegateType) +
                        this.BuildArgumentList(delegateType.TypeArguments),
                    this.CompilationAssemblyName()
                )
            }
            case enumType is EnumSymbol when EmitMetadataHelpers.IsSameCompilationUserAggregate(enumType) &&
                !enumType.EnclosingTypeArguments.IsDefaultOrEmpty {
                return (
                    GetMetadataTypeName(enumType.Definition ?? enumType) +
                        this.BuildArgumentList(enumType.EnclosingTypeArguments),
                    this.CompilationAssemblyName()
                )
            }
            case structSymbol is StructSymbol when EmitMetadataHelpers.IsSameCompilationUserAggregate(structSymbol) {
                return (GetMetadataTypeName(type), this.CompilationAssemblyName())
            }
            case interfaceSymbol is InterfaceSymbol when EmitMetadataHelpers.IsSameCompilationUserAggregate(
                interfaceSymbol
            ) {
                return (GetMetadataTypeName(type), this.CompilationAssemblyName())
            }
            case enumSymbol is EnumSymbol when EmitMetadataHelpers.IsSameCompilationUserAggregate(enumSymbol) {
                return (GetMetadataTypeName(type), this.CompilationAssemblyName())
            }
            case delegateTypeSymbol is DelegateTypeSymbol when EmitMetadataHelpers.IsSameCompilationUserAggregate(
                delegateTypeSymbol
            ) {
                return (GetMetadataTypeName(type), this.CompilationAssemblyName())
            }
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clrType) {
            return (
                clrType.FullName ?? clrType.Name,
                clrType.Assembly.FullName ?? clrType.Assembly.GetName().Name ?? this.CompilationAssemblyName()
            )
        }
        return (GetMetadataTypeName(type), this.CompilationAssemblyName())
    }

    /// Builds the `[[arg],[arg]]` instantiation suffix, qualifying each
    /// argument with its OWN assembly — the whole point of the recursion, since
    /// an imported definition is routinely closed over a same-compilation
    /// argument.
    /// @param typeArguments The symbolic type arguments.
    /// @returns The bracketed argument list.
    private func BuildArgumentList(typeArguments ImmutableArray[TypeSymbol]) string {
        let parts = typeArguments.Select(
            (argument TypeSymbol) -> {
                let (name, assembly) = this.GetSerializedTypeParts(argument)
                return "[" + name + ", " + assembly + "]"
            }
        )
        return "[" + string.Join(",", parts) + "]"
    }

    /// Builds the `System.Nullable`1` instantiation over
    /// [`underlying`](paramref), resolving the open definition through the
    /// compilation's reference set rather than the emitting host's, so the
    /// assembly it names is the one the emitted assembly actually references.
    /// @param underlying The value-type underlying type.
    /// @returns The name and assembly parts of the nullable instantiation.
    private func BuildNullableParts(underlying TypeSymbol)(Name string, Assembly string) {
        let (innerName, innerAssembly) = this.GetSerializedTypeParts(underlying)
        let suffix = "[[" + innerName + ", " + innerAssembly + "]]"
        if this.emitCtx.TryResolveType("System.Nullable`1", requireExternalVisibility: false, out var nullableOpen) &&
            nullableOpen != nil {
            return (
                (nullableOpen.FullName ?? "System.Nullable`1") + suffix,
                (nullableOpen.Assembly.FullName ?? nullableOpen.Assembly.GetName().Name ?? innerAssembly)
            )
        }
        // Defensive: every reference set that can compile a nilable value type
        // carries the core library, so this is unreachable in practice.
        return ("System.Nullable`1" + suffix, innerAssembly)
    }

    /// Issue #4098: serialises a G# STRUCTURAL type — `map`, tuple,
    /// `func`, `chan`, `sequence` — as the BCL type it projects
    /// onto, closed over its components SYMBOLICALLY.
    /// @remarks <b>What was wrong.</b> Each structural symbol computes its own
    /// `ClrType` by closing an open BCL definition over its components. A
    /// same-compilation component has none while binding, so the structural
    /// symbol's `ClrType` came out null and the switch fell through to
    /// `GetMetadataTypeName`'s `default:` arm — bare
    /// `type.Name`, which for these kinds is the G# DISPLAY spelling
    /// (`map[string,Status]`, `(Status) -> bool`, `chan`),
    /// qualified to the compilation's own assembly. Nothing can decode
    /// that.
    ///
    /// <b>Why there is no <c>{ ClrType: null }</c> guard.</b> The obvious
    /// spelling of these arms — gate on a null `ClrType`, the way the
    /// `StructSymbol`/`InterfaceSymbol` arms do — would leave a
    /// quieter half of the same defect in place.
    /// `map[string, List[Status]]` has a component whose `ClrType` is
    /// NON-null: `List<object>`, closed over the erasure surrogate.
    /// So `MapTypeSymbol.MakeClrType` succeeds, and the `ClrType`
    /// fallback below wrote
    /// `Dictionary`2[[String],[List`1[[System.Int32]]]]` — a name that
    /// RESOLVES, to the wrong type. Measured, not reasoned. The sibling
    /// wrapper arms (slice, array, rectangular, nullable) already recurse
    /// symbolically without such a guard for exactly this reason; these follow
    /// them.
    ///
    /// <b>Where the projection decisions come from.</b> Each is taken
    /// from the symbol that already owns it rather than restated here:
    /// (cref:ChannelTypeSymbol.OpenClrDefinition) for the channel
    /// direction and
    /// (cref:SequenceTypeSymbol.TryGetEnumerableInterfaceShape) for the
    /// sync/async sequence split. The open definition is then resolved through
    /// the COMPILATION's reference set, not the emitting host's, so the
    /// assembly named is the one the emitted assembly actually references —
    /// the same shape as (cref:BuildNullableParts).
    ///
    /// <b>What it declines.</b> A `func` above the shipped
    /// `Func`/`Action` arities has no spelling at all, and neither
    /// does a zero-element tuple. Those return `false` and fall
    /// through to the pre-existing behaviour rather than inventing a name;
    /// their `ClrType` is null for the same reason, so they are already
    /// emit-limited everywhere else.
    /// @param type The structural type symbol.
    /// @param parts The serialised name and assembly parts.
    /// @returns Whether a BCL projection exists for this shape.
    private func TryGetStructuralTypeParts(type TypeSymbol, out parts(Name string, Assembly string)) bool {
        switch type {
            case map_ is MapTypeSymbol {
                return this.TryCloseOpenDefinition(
                    "System.Collections.Generic.Dictionary`2",
                    [](Name string, Assembly string){
                        this.GetSerializedTypeParts(map_.KeyType),
                        this.GetSerializedTypeParts(map_.ValueType)
                    },
                    out parts
                )
            }
            case channel is ChannelTypeSymbol {
                return this.TryCloseOpenDefinition(
                    if ChannelTypeSymbol.OpenClrDefinition(channel.Direction) is {FullName: {} channelName} {
                        channelName
                    } else {
                        "System.Threading.Channels.Channel`1"
                    },
                    [](Name string, Assembly string){this.GetSerializedTypeParts(channel.ElementType)},
                    out parts
                )
            }
            case _ is SequenceTypeSymbol or
                _ is AsyncSequenceTypeSymbol when SequenceTypeSymbol.TryGetEnumerableInterfaceShape(
                    type,
                    out var openSequence,
                    out var element
                ) &&
                openSequence is {FullName: {} sequenceName} {
                return this.TryCloseOpenDefinition(
                    sequenceName,
                    [](Name string, Assembly string){this.GetSerializedTypeParts(element)},
                    out parts
                )
            }
            case tuple is TupleTypeSymbol {
                return this.TryGetTupleParts(tuple.ElementTypes, out parts)
            }
            case function is FunctionTypeSymbol {
                return this.TryGetFunctionParts(function, out parts)
            }
        }
        parts = default((Name string, Assembly string))
        return false
    }

    /// Serialises a tuple as the `System.ValueTuple`N` family, nesting the
    /// tail into `TRest` above arity 7 exactly as
    /// `TupleTypeSymbol`'s CLR builder does.
    /// @param elements The element types.
    /// @param parts The serialised name and assembly parts.
    /// @returns Whether the tuple has a `ValueTuple` spelling.
    private func TryGetTupleParts(elements ImmutableArray[TypeSymbol], out parts(Name string, Assembly string)) bool {
        if elements.IsDefaultOrEmpty {
            parts = default((Name string, Assembly string))
            return false
        }
        if elements.Length <= 7 {
            return this.TryCloseOpenDefinition(
                "System.ValueTuple`" + elements.Length.ToString(CultureInfo.InvariantCulture),
                elements.Select(this.GetSerializedTypeParts).ToArray(),
                out parts
            )
        }
        if !this.TryGetTupleParts(ImmutableArray.CreateRange(elements.Skip(7)), out var rest) {
            parts = default((Name string, Assembly string))
            return false
        }
        let arguments = elements.Take(7).Select(this.GetSerializedTypeParts).Append(rest).ToArray()
        return this.TryCloseOpenDefinition("System.ValueTuple`8", arguments, out parts)
    }

    /// Serialises a `func` type as `System.Action`N` (void return) or
    /// `System.Func`N+1`, using the same void rule
    /// `FunctionTypeSymbol`'s CLR builder applies.
    /// @param function The function type.
    /// @param parts The serialised name and assembly parts.
    /// @returns Whether a shipped delegate shape exists for this arity.
    private func TryGetFunctionParts(function FunctionTypeSymbol, out parts(Name string, Assembly string)) bool {
        const MaxDelegateArity = 16
        let parameterCount = function.ParameterTypes.Length
        if parameterCount > MaxDelegateArity {
            parts = default((Name string, Assembly string))
            return false
        }
        let arguments = function.ParameterTypes.Select(this.GetSerializedTypeParts).ToList()
        if FunctionTypeSymbol.IsVoidReturn(function.ReturnType) {
            // `System.Action` is not generic, so it takes no argument list.
            return if parameterCount == 0 {
                this.TryCloseOpenDefinition("System.Action", Array.Empty[(string, string)](), out parts)
            } else {
                this.TryCloseOpenDefinition(
                    "System.Action`" + parameterCount.ToString(CultureInfo.InvariantCulture),
                    arguments,
                    out parts
                )
            }
        }
        arguments.Add(this.GetSerializedTypeParts(function.ReturnType))
        return this.TryCloseOpenDefinition(
            "System.Func`" + arguments.Count.ToString(CultureInfo.InvariantCulture),
            arguments,
            out parts
        )
    }

    /// Resolves an open BCL definition through the COMPILATION's reference set
    /// and closes it over already-serialised argument parts.
    /// @remarks The host's own `typeof(Dictionary<,>)` is deliberately not
    /// used: the name written into the blob must be the one the emitted
    /// assembly references. Never `MakeGenericType` — a same-compilation
    /// argument has no CLR type to close over, which is the whole reason this
    /// serialiser exists.
    /// @param openDefinitionName The open definition's full metadata name.
    /// @param argumentParts The serialised arguments, empty for a non-generic definition.
    /// @param parts The serialised name and assembly parts.
    /// @returns Whether the reference set declares the definition.
    private func TryCloseOpenDefinition(
        openDefinitionName string,
        argumentParts IReadOnlyCollection[(Name string, Assembly string)],
        out parts(Name string, Assembly string)
    ) bool {
        if !this.emitCtx.TryResolveType(openDefinitionName, requireExternalVisibility: false, out var open_) ||
            open_ == nil {
            parts = default((Name string, Assembly string))
            return false
        }
        let suffix = if argumentParts.Count == 0 {
            string.Empty
        } else {
            "[" +
                string.Join(
                    ",",
                    argumentParts.Select(
                        (part(Name string, Assembly string)) -> "[" + part.Name + ", " + part.Assembly + "]"
                    )
                ) +
                "]"
        }
        parts = (
            (open_.FullName ?? openDefinitionName) + suffix,
            open_.Assembly.FullName ?? open_.Assembly.GetName().Name ?? this.CompilationAssemblyName()
        )
        return true
    }

    /// Gets the identity of the assembly being emitted.
    /// @returns The assembly's simple name.
    private func CompilationAssemblyName() string -> this.emitCtx.AssemblyNameOverride ??
        this.emitCtx.Program.PackageName ??
        "Default"

    private func WriteCustomAttributeNamedArg(bb BlobBuilder, attributeType Type, arg BoundAttributeArgument) {
        if !TryResolveNamedMember(attributeType, arg, out var member, out var name) {
            throw InvalidOperationException("Named attribute members must be validated before encoding.")
        }
        var memberType Type
        var kindTag uint8
        if member is PropertyInfo prop {
            kindTag = uint8(0x54)
            memberType = prop.PropertyType
        } else {
            let field = cast[FieldInfo](member)
            kindTag = uint8(0x53)
            memberType = field.FieldType
        }
        bb.WriteByte(kindTag)
        WriteCustomAttributeFieldOrPropertyType(bb, memberType)
        bb.WriteSerializedString(name)
        WriteCustomAttributeFixedArg(bb, memberType, arg)
    }

    private func WriteUserCustomAttributeNamedArg(
        bb BlobBuilder,
        attributeType StructSymbol,
        arg BoundAttributeArgument
    ) {
        if !TryResolveUserNamedMember(
            this,
            attributeType,
            arg,
            out var memberType,
            out var writeType,
            out var isProperty,
            out var name,
            out _,
            out _
        ) {
            throw InvalidOperationException("Named attribute members must be validated before encoding.")
        }
        bb.WriteByte(
            if isProperty {
                uint8(0x54)
            } else {
                uint8(0x53)
            }
        )
        this.WriteUserCustomAttributeFieldOrPropertyType(bb, memberType!!, writeType!!)
        bb.WriteSerializedString(name)
        let normalizedWriteType = NormalizeWellKnownType(writeType)!!
        this.WriteCustomAttributeFixedArg(bb, normalizedWriteType, arg)
    }

    private func WriteUserCustomAttributeFieldOrPropertyType(bb BlobBuilder, memberType TypeSymbol, writeType Type) {
        let unwrapped = UnwrapAttributeReferenceNullability(memberType) ?? memberType
        if unwrapped is EnumSymbol || TryGetHandleBackedEnumDefinition(unwrapped, out _) {
            bb.WriteByte(0x55)
            bb.WriteSerializedString(this.GetSerializedTypeName(unwrapped))
            return
        }
        if GetOneDimensionalArrayElementType(unwrapped) is {} arrayElem &&
            (arrayElem is EnumSymbol || TryGetHandleBackedEnumDefinition(arrayElem, out _)) {
            bb.WriteByte(0x1D)
            bb.WriteByte(0x55)
            bb.WriteSerializedString(this.GetSerializedTypeName(arrayElem))
            return
        }
        WriteCustomAttributeFieldOrPropertyType(bb, writeType)
    }

    shared {
        /// Issue #1354: returns `true` when a per-position
        /// `[NullableAttribute]` must be emitted for a field/property — i.e. the
        /// flags array is non-empty AND contains at least one byte that is not
        /// (cref:NullableFlagsBuilder.NotAnnotated) (a `2` nullable
        /// position or a `0` oblivious position). When every position is
        /// non-null the type-level `NullableContextAttribute(1)` covers it.
        /// @param flags The DFS pre-order nullability byte array.
        /// @returns `true` when the attribute must be emitted.
        internal func ShouldEmitPerPositionNullable(
            flags ImmutableArray[uint8]
        ) bool -> MethodNullabilityPlan.NeedsAttribute(flags, NullableFlagsBuilder.NotAnnotated)

        internal func ShouldEmitRelationshipNullable(type TypeSymbol, flags ImmutableArray[uint8]) bool {
            if flags.IsDefaultOrEmpty {
                return false
            }
            for flag in flags {
                if flag == NullableFlagsBuilder.Annotated {
                    return true
                }
            }
            return ContainsPlatformPosition(type)
        }

        private func ContainsPlatformPosition(type TypeSymbol?) bool {
            if type == nil {
                return false
            }
            if type.ReferenceNullability == ReferenceNullabilityKind.Platform {
                return true
            }
            for element in type.GetElementPositions() {
                if ContainsPlatformPosition(element) {
                    return true
                }
            }
            return false
        }

        private func GetSubstitutedConstructorParameters(
            attributeType StructSymbol,
            ctor ConstructorSymbol
        ) ImmutableArray[ParameterSymbol] {
            let source = ctor.Parameters
            if source.IsDefaultOrEmpty {
                return source
            }
            let substitutedTypes = attributeType.GetConstructorParameterTypesForConstruction(ctor)
            let builder = ImmutableArray.CreateBuilder[ParameterSymbol](source.Length)
            for var i = 0; i < source.Length; i++ {
                let parameter = source[i]
                let substituted = ParameterSymbol(parameter, substitutedTypes[i], parameter.DeclaringSyntax)
                if parameter.HasExplicitDefaultValue {
                    substituted.SetExplicitDefaultValue(parameter.ExplicitDefaultValue)
                }
                builder.Add(substituted)
            }
            return builder.MoveToImmutable()
        }

        private func TryMapUserAttributeConstructorArgumentSlots(
            parameters ImmutableArray[ParameterSymbol],
            attribute BoundAttribute,
            desiredForm AttributeConstructorArgumentForm,
            @NotNullWhen(true) out slots []?object?,
            @NotNullWhen(true) out expandedTail List[BoundAttributeArgument]?,
            @NotNullWhen(true) out argumentSlotIndices []?int32,
            out positionalConflict BoundAttributeArgument?
        ) bool {
            slots = nil
            expandedTail = nil
            argumentSlotIndices = nil
            positionalConflict = nil
            let arguments = attribute.PositionalArguments
            let expanded = desiredForm == AttributeConstructorArgumentForm.ParamsExpanded
            let hasParams = parameters.Length > 0 && parameters[parameters.Length - 1].IsVariadic
            let fixedCount = if expanded && hasParams {
                parameters.Length - 1
            } else {
                parameters.Length
            }
            if (expanded && !hasParams) || (!expanded && arguments.Length > parameters.Length) {
                return false
            }
            let mappedSlots = [parameters.Length]object?
            let filled = [parameters.Length]bool
            let tail = List[BoundAttributeArgument]()
            let slotIndices = [arguments.Length]int32
            var sawOutOfPositionName = false
            for var sourceIndex = 0; sourceIndex < arguments.Length; sourceIndex++ {
                let argument = arguments[sourceIndex]
                var index = sourceIndex
                if argument.Name is {} name {
                    index = -1
                    for var i = 0; i < parameters.Length; i++ {
                        if parameters[i].Name == name {
                            index = i
                            break
                        }
                    }
                    sawOutOfPositionName |= index != sourceIndex
                } else {
                    if sawOutOfPositionName {
                        return false
                    }
                    if expanded && sourceIndex >= fixedCount {
                        slotIndices[sourceIndex] = -1 - tail.Count
                        tail.Add(argument)
                        continue
                    }
                }
                if index < 0 || (expanded && index == parameters.Length - 1) {
                    return false
                }
                if index >= parameters.Length {
                    positionalConflict = argument
                    return false
                }
                if (filled[index]) {
                    positionalConflict = argument
                    return false
                }
                mappedSlots[index] = argument
                filled[index] = true
                slotIndices[sourceIndex] = index
            }
            var usedDefault = false
            for var i = 0; i < fixedCount; i++ {
                if !filled[i] {
                    if !parameters[i].HasExplicitDefaultValue {
                        return false
                    }
                    usedDefault = true
                    mappedSlots[i] = parameters[i].ExplicitDefaultValue
                    filled[i] = true
                    continue
                }
            }
            if !expanded {
                for var i = fixedCount; i < parameters.Length; i++ {
                    if !filled[i] {
                        return false
                    }
                }
                if (desiredForm == AttributeConstructorArgumentForm.Normal && usedDefault) ||
                    (desiredForm == AttributeConstructorArgumentForm.Defaulted && !usedDefault) {
                    return false
                }
            }
            slots = mappedSlots
            expandedTail = tail
            argumentSlotIndices = slotIndices
            return true
        }

        private func TryBuildUserAttributeConstructorArguments(
            slots []object?,
            expandedTail List[BoundAttributeArgument],
            argumentSlotIndices []int32,
            parameters ImmutableArray[ParameterSymbol],
            parameterTypes []Type,
            desiredForm AttributeConstructorArgumentForm,
            @NotNullWhen(true) out effectiveArguments []?object?,
            @NotNullWhen(true) out conversions []?AttributeArgumentConversionKind
        ) bool {
            effectiveArguments = nil
            conversions = nil
            let expanded = desiredForm == AttributeConstructorArgumentForm.ParamsExpanded
            let fixedCount = if expanded {
                parameters.Length - 1
            } else {
                parameters.Length
            }
            let slotConversions = [parameters.Length]AttributeArgumentConversionKind
            for var i = 0; i < fixedCount; i++ {
                if slots[i] is not BoundAttributeArgument supplied {
                    continue
                }
                let conversion = ClassifyAttributeArgumentConversion(
                    supplied.Value,
                    parameterTypes[i],
                    supplied.Type,
                    parameters[i].Type
                )
                if conversion == AttributeArgumentConversionKind.NotApplicable {
                    return false
                }
                slotConversions[i] = conversion
            }
            let argumentConversions = [argumentSlotIndices.Length]AttributeArgumentConversionKind
            if !expanded {
                for var sourceIndex = 0; sourceIndex < argumentSlotIndices.Length; sourceIndex++ {
                    argumentConversions[sourceIndex] = slotConversions[argumentSlotIndices[sourceIndex]]
                }
                effectiveArguments = slots
                conversions = argumentConversions
                return true
            }
            let elementType Type? = parameterTypes[parameters.Length - 1].GetElementType()
            if elementType == nil {
                return false
            }
            let declaredElementType = GetOneDimensionalArrayElementType(parameters[parameters.Length - 1].Type)
            let tail = [expandedTail.Count]object?
            let tailConversions = [expandedTail.Count]AttributeArgumentConversionKind
            for var i = 0; i < expandedTail.Count; i++ {
                let argument = expandedTail[i]
                let conversion = ClassifyAttributeArgumentConversion(
                    argument.Value,
                    elementType,
                    argument.Type,
                    declaredElementType
                )
                if conversion == AttributeArgumentConversionKind.NotApplicable {
                    return false
                }
                tail[i] = argument
                tailConversions[i] = conversion
            }
            for var sourceIndex = 0; sourceIndex < argumentSlotIndices.Length; sourceIndex++ {
                let slotIndex = argumentSlotIndices[sourceIndex]
                argumentConversions[sourceIndex] = if slotIndex >= 0 {
                    slotConversions[slotIndex]
                } else {
                    tailConversions[-1 - slotIndex]
                }
            }
            let result = [parameters.Length]object?
            for var i = 0; i < fixedCount; i++ {
                result[i] = slots[i]
            }
            result[parameters.Length - 1] = tail
            effectiveArguments = result
            conversions = argumentConversions
            return true
        }

        /// Projects a same-compilation constructor's parameter types onto CLR
        /// types, naming the first parameter that has none.
        /// @param parameters The constructor's parameters.
        /// @param clrTypes The projected types, when every parameter has one.
        /// @param unsupported Issue #4097: the first parameter whose type has no `ClrType` — a
        /// same-compilation type, whose TypeDef only exists at emit. The caller
        /// needs to know WHICH parameter so it can say so instead of reporting the
        /// unrelated "no constructor accepts these arguments".
        /// @returns Whether every parameter projected.
        private func TryGetClrParameterTypes(
            parameters ImmutableArray[ParameterSymbol],
            @NotNullWhen(true) out clrTypes []?Type,
            out unsupported ParameterSymbol?
        ) bool {
            clrTypes = [parameters.Length]Type
            unsupported = nil
            for var i = 0; i < parameters.Length; i++ {
                if !TryGetAttributeParameterWriteType(parameters[i].Type, out var clr) {
                    clrTypes = nil
                    unsupported = parameters[i]
                    return false
                }
                clrTypes!![i] = clr
            }
            return true
        }

        private func IsMetadataSystemType(type TypeSymbol) bool -> type is MetadataTypeSymbol md &&
            md.FullName == "System.Type"

        private func TryGetHandleBackedEnumDefinition(
            type TypeSymbol?,
            @NotNullWhen(true) out enumDef MetadataTypeSymbol?
        ) bool {
            let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
            if bare is MetadataTypeSymbol md && md.Kinds.IsEnum {
                enumDef = md
                return true
            }
            if bare is ConstructedMetadataTypeSymbol cmd && cmd.Definition.Kinds.IsEnum {
                enumDef = cmd.Definition
                return true
            }
            enumDef = nil
            return false
        }

        private func TryGetHandleBackedEnumUnderlyingClrType(
            type TypeSymbol?,
            @NotNullWhen(true) out underlyingClr Type?
        ) bool {
            if !TryGetHandleBackedEnumDefinition(type, out var enumDef) {
                underlyingClr = nil
                return false
            }
            for field in enumDef.Fields {
                if (field.Flags & FieldAttributes.Static) == 0 && field.Name == "value__" {
                    let underlying = MetadataModifiers.Strip(field.FieldType)
                    if MetadataTypeSymbolQueries.TryGetLegacyClrType(underlying, out var directClr) {
                        underlyingClr = directClr
                        return true
                    }
                    let special = MetadataTypeSubstitution.TryGetSpecialType(enumDef.Module.Set, underlying)
                    underlyingClr = switch special {
                        case SpecialType.SByte: typeof(int8)
                        case SpecialType.Byte: typeof(uint8)
                        case SpecialType.Int16: typeof(int16)
                        case SpecialType.UInt16: typeof(uint16)
                        case SpecialType.Int32: typeof(int32)
                        case SpecialType.UInt32: typeof(uint32)
                        case SpecialType.Int64: typeof(int64)
                        case SpecialType.UInt64: typeof(uint64)
                        default: typeof(int32)
                    }
                    return true
                }
            }
            underlyingClr = typeof(int32)
            return true
        }

        private func TryGetAttributeEffectiveClrType(type TypeSymbol?, @NotNullWhen(true) out clr Type?) bool {
            let unwrapped = UnwrapAttributeReferenceNullability(type)
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(unwrapped, out var direct) {
                clr = direct
                return true
            }
            if unwrapped != nil && IsMetadataSystemType(MetadataModifiers.Strip(unwrapped)) {
                clr = typeof(Type)
                return true
            }
            if MetadataTypeSymbolQueries.IsObjectType(unwrapped) {
                clr = typeof(object)
                return true
            }
            clr = nil
            return false
        }

        /// The CLR type the fixed-argument writer should encode one same-compilation
        /// constructor parameter AS.
        /// @remarks Issue #4097, found in the Oahu corpus: a user attribute whose
        /// constructor parameter is a same-compilation ENUM —
        /// `@OahuCapability(CapabilityClass.Safe)` — has no `ClrType`
        /// while the blob is built, because the enum's TypeDef only exists at emit.
        /// The whole attribute used to be dropped in silence, and a first pass at
        /// this issue reported it as unsupported. Both are wrong: the program is
        /// legal, and ECMA-335 II.23.3 writes an enum-typed fixed argument as its
        /// UNDERLYING primitive, which is available here.
        ///
        /// Three facts make this a substitution rather than a feature. The
        /// underlying type of a G# enum is always `int32`; the bound argument
        /// value is already that underlying constant, not a symbol (the binder's
        /// enum-literal arm stores `lit.Value`); and the constructor's own
        /// token and signature come from the emitted `MethodDef` via the
        /// injected resolvers, so nothing on this path has to encode the enum type
        /// itself. Only the value's WIDTH was ever missing.
        /// @param type The declared parameter type.
        /// @param writeType The CLR type to encode the argument as.
        /// @returns Whether the parameter can be encoded at all.
        private func TryGetAttributeParameterWriteType(type TypeSymbol?, @NotNullWhen(true) out writeType Type?) bool {
            let unwrapped = UnwrapAttributeReferenceNullability(type)
            if !DeclarationBinder.IsValidAttributeParameterType(unwrapped) {
                writeType = nil
                return false
            }
            if TryGetAttributeEffectiveClrType(unwrapped, out var declared) {
                writeType = declared
                return true
            }
            if unwrapped is EnumSymbol sourceEnum &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(sourceEnum.UnderlyingType, out var underlying) {
                writeType = underlying
                return true
            }
            if TryGetHandleBackedEnumUnderlyingClrType(unwrapped, out var mdEnumUnderlying) {
                writeType = mdEnumUnderlying
                return true
            }
            // Issue #4144: the array sibling of the case above — a same-
            // compilation enum ARRAY parameter (`Kinds []Status`) or a
            // handle-backed `[]Type` / `[]ImportedEnum` / `[]object` array — has
            // no `ClrType` on the ARRAY type either. Resolve the element write
            // type and form the 1-D vector CLR shape.
            let arrayElementType TypeSymbol? = GetOneDimensionalArrayElementType(unwrapped)
            if arrayElementType != nil &&
                TryGetAttributeParameterWriteType(arrayElementType, out var elementWriteType) &&
                !elementWriteType.IsArray {
                writeType = elementWriteType.MakeArrayType()
                return true
            }
            writeType = nil
            return false
        }

        /// Describes the supplied positional arguments by their SOURCE types, for
        /// the GS0583 message — the same information C# puts in CS1503.
        /// @param positional The bound positional arguments.
        /// @returns A comma-separated list of type names, empty for no arguments.
        private func DescribeArgumentList(positional ImmutableArray[BoundAttributeArgument]) string -> string.Join(
            ", ",
            positional.Select(
                (argument BoundAttributeArgument) -> argument.Type?.Name ??
                    (
                        if argument.Value is {} value {
                            value.GetType().Name
                        } else {
                            "nil"
                        }
                    )
            )
        )

        private func ResolveAttributeConstructor(
            attributeType Type,
            attribute BoundAttribute,
            out effectiveArguments []object?,
            out memberArguments ImmutableArray[BoundAttributeArgument]
        ) ConstructorInfo? {
            effectiveArguments = Array.Empty[object?]()
            memberArguments = ImmutableArray[BoundAttributeArgument].Empty
            ValidateUniqueNamedConstructorArguments(attribute)
            ValidateNamedAttributeMembers(attributeType, attribute)
            let constructor ConstructorInfo? = TryResolveImportedAttributeConstructor(
                attributeType,
                attribute,
                out effectiveArguments,
                out var duplicateNamedArgument,
                out var positionalConflict,
                out var isAmbiguous,
                out var unsupportedParameter
            )
            if constructor != nil {
                memberArguments = attribute.NamedArguments
                return constructor
            }
            if isAmbiguous {
                EmitDiagnosticException.Throw(
                    attribute.Syntax,
                    "Ambiguous constructor for attribute '${attributeType.Name}': more than one 'init(...)' overload accepts the given arguments. Add an explicit conversion or change the argument types to disambiguate."
                )
            }
            if duplicateNamedArgument != nil {
                EmitDiagnosticException.ThrowDiagnostic(
                    duplicateNamedArgument.Syntax ?? attribute.Syntax,
                    DiagnosticDescriptors.DuplicateNamedArgument,
                    duplicateNamedArgument.Name
                )
            }
            if positionalConflict != nil {
                EmitDiagnosticException.ThrowDiagnostic(
                    positionalConflict.Syntax ?? attribute.Syntax,
                    DiagnosticDescriptors.NamedArgumentAlsoSpecifiedPositionally,
                    positionalConflict.Name,
                    positionalConflict.Name
                )
            }
            if unsupportedParameter is {} offendingParameter {
                EmitDiagnosticException.ThrowDiagnostic(
                    attribute.Syntax,
                    DiagnosticDescriptors.AttributeConstructorParameterInvalidType,
                    offendingParameter.Name ?? "?",
                    ClrNullability.GetParameterTypeSymbol(offendingParameter).Name
                )
            }
            return nil
        }

        private func ValidateNamedAttributeMembers(attributeType Type, attribute BoundAttribute) {
            let seenMemberNames = HashSet[string](StringComparer.Ordinal)
            for memberArgument in attribute.NamedArguments {
                let memberName = Invariant.Required(
                    memberArgument.Name,
                    "a named attribute member argument has a name",
                    expression: "memberArgument.Name"
                )
                if !TryResolveNamedMember(attributeType, memberArgument, out var member, out var metadataName) {
                    EmitDiagnosticException.ThrowDiagnostic(
                        memberArgument.Syntax ?? attribute.Syntax,
                        DiagnosticDescriptors.AttributeNamedArgumentNotFound,
                        memberArgument.Name,
                        attributeType.Name
                    )
                }
                if !seenMemberNames.Add(metadataName!!) {
                    EmitDiagnosticException.ThrowDiagnostic(
                        memberArgument.Syntax ?? attribute.Syntax,
                        DiagnosticDescriptors.DuplicateNamedArgument,
                        memberName
                    )
                }
                let memberType = if member is PropertyInfo property {
                    property.PropertyType
                } else {
                    (cast[FieldInfo](member!!)).FieldType
                }
                if !IsValidAttributeMemberType(memberType) {
                    EmitDiagnosticException.ThrowDiagnostic(
                        memberArgument.Syntax ?? attribute.Syntax,
                        DiagnosticDescriptors.AttributeNamedMemberInvalidType,
                        memberArgument.Name,
                        memberType.Name
                    )
                }
                if !IsNamedAttributeMemberArgumentAssignable(memberArgument, memberType) {
                    EmitDiagnosticException.ThrowDiagnostic(
                        memberArgument.Syntax ?? attribute.Syntax,
                        DiagnosticDescriptors.AttributeNamedArgumentTypeMismatch,
                        memberArgument.Name,
                        memberArgument.Type.Name,
                        memberType.Name
                    )
                }
            }
        }

        private func ValidateUserNamedAttributeMembers(
            owner CustomAttributeEncoder,
            attributeType StructSymbol,
            attribute BoundAttribute
        ) {
            let seenMemberNames = HashSet[string](StringComparer.Ordinal)
            for memberArgument in attribute.NamedArguments {
                let memberName = Invariant.Required(
                    memberArgument.Name,
                    "a named attribute member argument has a name",
                    expression: "memberArgument.Name"
                )
                if !TryResolveUserNamedMember(
                    owner,
                    attributeType,
                    memberArgument,
                    out var memberType,
                    out var writeType,
                    out _,
                    out var metadataName,
                    out var hasInvalidMemberType,
                    out _
                ) {
                    if hasInvalidMemberType {
                        EmitDiagnosticException.ThrowDiagnostic(
                            memberArgument.Syntax ?? attribute.Syntax,
                            DiagnosticDescriptors.AttributeNamedMemberInvalidType,
                            memberArgument.Name,
                            memberType?.Name ?? "?"
                        )
                    }
                    EmitDiagnosticException.ThrowDiagnostic(
                        memberArgument.Syntax ?? attribute.Syntax,
                        DiagnosticDescriptors.AttributeNamedArgumentNotFound,
                        memberArgument.Name,
                        attributeType.Name
                    )
                }
                if !seenMemberNames.Add(metadataName!!) {
                    EmitDiagnosticException.ThrowDiagnostic(
                        memberArgument.Syntax ?? attribute.Syntax,
                        DiagnosticDescriptors.DuplicateNamedArgument,
                        memberName
                    )
                }
                if !IsNamedAttributeMemberArgumentAssignable(memberArgument, writeType!!, memberType) {
                    EmitDiagnosticException.ThrowDiagnostic(
                        memberArgument.Syntax ?? attribute.Syntax,
                        DiagnosticDescriptors.AttributeNamedArgumentTypeMismatch,
                        memberArgument.Name,
                        memberArgument.Type.Name,
                        memberType!!.Name
                    )
                }
            }
        }

        private func IsNamedAttributeMemberArgumentAssignable(
            memberArgument BoundAttributeArgument,
            writeType Type,
            declaredMemberType TypeSymbol? = nil
        ) bool {
            if ArgAssignable(memberArgument.Value, writeType, memberArgument.Type, declaredMemberType) {
                return true
            }
            if memberArgument.Value is not{} value {
                return false
            }
            let unwrappedSupplied = UnwrapAttributeReferenceNullability(memberArgument.Type)
            let unwrappedDeclared = UnwrapAttributeReferenceNullability(declaredMemberType)
            if EmitMetadataHelpers.IsEnumType(unwrappedSupplied) ||
                EmitMetadataHelpers.IsEnumType(unwrappedDeclared) ||
                writeType.IsEnumSafe() {
                return false
            }
            var suppliedClr Type? = nil
            if MethodBodyHandleQueries.TryGetNumericSpecialType(unwrappedSupplied, out var suppliedSpecial) &&
                MethodBodyHandleQueries.TryGetHostNumericType(suppliedSpecial, out var hostNumeric) {
                suppliedClr = hostNumeric
            } else if MetadataTypeSymbolQueries.TryGetLegacyClrType(unwrappedSupplied, out var legacySuppliedClr) {
                suppliedClr = legacySuppliedClr
            }
            if suppliedClr == nil ||
                suppliedClr.IsEnumSafe() ||
                !NumericWideningLattice.IsNumericPrimitive(suppliedClr.FullName) {
                return false
            }
            let normalizedSource = NormalizeWellKnownType(suppliedClr)!!
            let normalizedTarget = NormalizeWellKnownType(writeType)!!
            if NumericWideningLattice.IsWidening(normalizedSource, normalizedTarget) {
                return true
            }
            return ExpressionBinder.TryAdaptIntegerLiteral(
                value,
                TypeSymbol.FromClrTypeWithoutNullability(normalizedTarget, NullabilityFreeReason.IdentityComparison),
                out _
            )
        }

        private func FindUserAttributeConstructor(
            attributeType StructSymbol,
            attr BoundAttribute,
            allowPrimary bool,
            allowExplicit bool,
            out ambiguous bool,
            out positionalConflict BoundAttributeArgument?,
            out unsupportedParameter ParameterSymbol?
        ) UserAttributeConstructorCandidate? {
            ambiguous = false
            positionalConflict = nil
            unsupportedParameter = nil
            var sawProjectableCandidate = false
            let constructorCandidates = List[
                (Constructor ConstructorSymbol?, Parameters ImmutableArray[ParameterSymbol])
            ]()
            if attributeType.HasPrimaryConstructor &&
                allowPrimary &&
                !attributeType.EffectiveExplicitConstructors.Any(
                    (ctor ConstructorSymbol) -> ctor.IsSynthesizedFromPrimaryConstructor
                ) {
                constructorCandidates.Add((nil, attributeType.PrimaryConstructorParameters))
            }
            if allowExplicit {
                for ctor in attributeType.EffectiveExplicitConstructors {
                    constructorCandidates.Add((ctor, GetSubstitutedConstructorParameters(attributeType, ctor)))
                }
            }
            let candidates = List[UserAttributeConstructorCandidate]()
            for (ctor, parameters) in constructorCandidates {
                for desiredForm in Enum.GetValues[AttributeConstructorArgumentForm]() {
                    if !TryMapUserAttributeConstructorArgumentSlots(
                        parameters,
                        attr,
                        desiredForm,
                        out var slots,
                        out var expandedTail,
                        out var argumentSlotIndices,
                        out var conflict
                    ) {
                        positionalConflict ??= conflict
                        continue
                    }
                    if !TryGetClrParameterTypes(parameters, out var candidateParamTypes, out var offending) {
                        unsupportedParameter ??= offending
                        break
                    }
                    sawProjectableCandidate = true
                    if !TryBuildUserAttributeConstructorArguments(
                        slots,
                        expandedTail,
                        argumentSlotIndices,
                        parameters,
                        candidateParamTypes,
                        desiredForm,
                        out var candidateArguments,
                        out var candidateConversions
                    ) {
                        continue
                    }
                    candidates.Add(
                        UserAttributeConstructorCandidate(
                            ctor,
                            desiredForm,
                            candidateParamTypes,
                            candidateArguments,
                            candidateConversions
                        )
                    )
                    break
                }
            }
            if candidates.Count > 0 {
                var bestIndex = -1
                for var i = 0; i < candidates.Count; i++ {
                    var beatsAll = true
                    for var j = 0; j < candidates.Count; j++ {
                        if i == j {
                            continue
                        }
                        if !IsBetterAttributeConstructorCandidate(
                            candidates[i].Conversions,
                            candidates[i].Form,
                            candidates[i].ParamTypes.Length,
                            candidates[j].Conversions,
                            candidates[j].Form,
                            candidates[j].ParamTypes.Length
                        ) {
                            beatsAll = false
                            break
                        }
                    }
                    if beatsAll {
                        bestIndex = i
                        break
                    }
                }
                ambiguous = bestIndex < 0
                return if ambiguous {
                    nil
                } else {
                    candidates[bestIndex]
                }
            }
            if sawProjectableCandidate {
                // Review feedback on PR #4137: an unprojectable parameter was
                // recorded before applicability was settled. If some other
                // layout-applicable constructor projected fine and the argument
                // types simply did not match it, the author's problem is the
                // arguments (GS0583), not a parameter type on a constructor that
                // was never going to be chosen (GS0584). Clearing the record here
                // keeps GS0584 when every layout-applicable candidate failed to
                // project.
                unsupportedParameter = nil
            }
            return nil
        }

        internal func SelectSourceAttributeConstructor(
            aggregate StructSymbol,
            attribute BoundAttribute
        ) FunctionSymbol? ->
        FindUserAttributeConstructor(aggregate, attribute, true, true, out _, out _, out _)?.Constructor?.Function

        internal func SelectAttributeNamedMember(type TypeSymbol, argument BoundAttributeArgument) object? {
            if argument.Name is not{} name {
                return nil
            }
            if DeclarationBinderHandleQueries.TryGetMetadataDefinition(type, out var definition) {
                let set = definition.Module.Set
                return MetadataCustomAttributeEncoder.SelectImportedNamedMember(
                    set,
                    MetadataTypeSymbolQueries.GetOrCreateImportContext(set, type),
                    type,
                    name,
                    out _
                )
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clrType) {
                return if TryResolveNamedMember(clrType, argument, out var member, out _) {
                    member
                } else {
                    nil
                }
            }
            if type is StructSymbol aggregate &&
                TryResolveUserNamedMember(
                    nil,
                    aggregate,
                    argument,
                    out _,
                    out _,
                    out _,
                    out _,
                    out _,
                    out var selected
                ) {
                return selected
            }
            return nil
        }

        private func TryResolveUserNamedMember(
            owner CustomAttributeEncoder?,
            attributeType StructSymbol,
            argument BoundAttributeArgument,
            out memberType TypeSymbol?,
            out writeType Type?,
            out isProperty bool,
            out metadataName string?,
            out hasInvalidMemberType bool,
            out selected object?
        ) bool {
            selected = nil
            memberType = nil
            writeType = nil
            isProperty = false
            metadataName = nil
            hasInvalidMemberType = false
            let emittedName = Invariant.Required(
                argument.Name,
                "a named attribute argument always has a member name",
                expression: "argument.Name"
            )
            for current in attributeType.GetHierarchy() {
                for staticProperty in current.StaticProperties {
                    if !staticProperty.IsIndexer &&
                        staticProperty.Parameters.Length == 0 &&
                        staticProperty.Name == emittedName {
                        return false
                    }
                }
                for staticField in current.StaticFields {
                    if !staticField.Name.StartsWith("<", StringComparison.Ordinal) && staticField.Name == emittedName {
                        return false
                    }
                }
                for constField in current.ConstFields {
                    if constField.Name == emittedName {
                        return false
                    }
                }
                for property in current.Properties {
                    if property.IsIndexer || property.Parameters.Length > 0 || property.Name != emittedName {
                        continue
                    }
                    if property.IsStatic ||
                        property.Accessibility != Accessibility.Public ||
                        !property.HasSetter ||
                        property.SetterAccessibility != Accessibility.Public {
                        return false
                    }
                    let resolvedType = current.SubstituteMemberType(property.Type)
                    memberType = resolvedType
                    isProperty = true
                    metadataName = property.Name
                    selected = property
                    if !TryGetAttributeParameterWriteType(resolvedType, out writeType) {
                        hasInvalidMemberType = true
                        return false
                    }
                    return true
                }
                for field in current.Fields {
                    if field.Name.StartsWith("<", StringComparison.Ordinal) || field.Name != emittedName {
                        continue
                    }
                    if field.IsStatic ||
                        field.IsConst ||
                        field.IsReadOnly ||
                        field.Accessibility != Accessibility.Public {
                        return false
                    }
                    let resolvedType = current.SubstituteMemberType(field.Type)
                    memberType = resolvedType
                    isProperty = false
                    metadataName = field.Name
                    selected = field
                    if !TryGetAttributeParameterWriteType(resolvedType, out writeType) {
                        hasInvalidMemberType = true
                        return false
                    }
                    return true
                }
                if current.ImportedBaseType is {} importedBaseType {
                    if MetadataSymbolEmitter.TryGetHandleBackedDefinition(importedBaseType, out var baseDef, out _) {
                        let set = baseDef.Module.Set
                        let context = owner?.emitCtx.ImportContext ??
                            MetadataTypeSymbolQueries.GetOrCreateImportContext(set, importedBaseType)
                        let member = MetadataCustomAttributeEncoder.SelectImportedNamedMember(
                            set,
                            context,
                            importedBaseType,
                            emittedName,
                            out memberType
                        )
                        if member != nil {
                            selected = member
                            isProperty = member is MetadataPropertySymbol
                            metadataName = member.Name
                            if !TryGetAttributeParameterWriteType(memberType, out writeType) {
                                hasInvalidMemberType = true
                                return false
                            }
                            return true
                        }
                    }
                    if MetadataTypeSymbolQueries.TryGetLegacyClrType(importedBaseType, out var importedBaseClr) &&
                        TryResolveNamedMember(importedBaseClr, argument, out var clrMember, out metadataName) {
                        selected = clrMember
                        if clrMember is PropertyInfo clrProperty {
                            isProperty = true
                            memberType = MemberLookup.GetClrPropertyTypeSymbol(importedBaseType, clrProperty)
                        } else {
                            let clrField = cast[FieldInfo](clrMember)
                            isProperty = false
                            memberType = MemberLookup.GetClrFieldTypeSymbol(importedBaseType, clrField)
                        }
                        if !TryGetAttributeParameterWriteType(memberType, out writeType) {
                            hasInvalidMemberType = true
                            return false
                        }
                        return true
                    }
                }
            }
            return false
        }

        internal func TryResolveImportedAttributeConstructor(
            attributeType Type,
            attribute BoundAttribute,
            out effectiveArguments []object?,
            out duplicateNamedArgument BoundAttributeArgument?,
            out positionalConflict BoundAttributeArgument?
        ) ConstructorInfo? -> TryResolveImportedAttributeConstructor(
            attributeType,
            attribute,
            out effectiveArguments,
            out duplicateNamedArgument,
            out positionalConflict,
            out _
        )

        internal func TryResolveImportedAttributeConstructor(
            attributeType Type,
            attribute BoundAttribute,
            out effectiveArguments []object?,
            out duplicateNamedArgument BoundAttributeArgument?,
            out positionalConflict BoundAttributeArgument?,
            out isAmbiguous bool
        ) ConstructorInfo? -> TryResolveImportedAttributeConstructor(
            attributeType,
            attribute,
            out effectiveArguments,
            out duplicateNamedArgument,
            out positionalConflict,
            out isAmbiguous,
            out _
        )

        internal func TryResolveImportedAttributeConstructor(
            attributeType Type,
            attribute BoundAttribute,
            out effectiveArguments []object?,
            out duplicateNamedArgument BoundAttributeArgument?,
            out positionalConflict BoundAttributeArgument?,
            out isAmbiguous bool,
            out unsupportedParameter ParameterInfo?
        ) ConstructorInfo? {
            effectiveArguments = Array.Empty[object?]()
            duplicateNamedArgument = nil
            positionalConflict = nil
            isAmbiguous = false
            unsupportedParameter = nil
            var sawProjectableCandidate = false
            let constructors = attributeType.GetConstructors(BindingFlags.Public | BindingFlags.Instance)
            let candidates = List[ImportedAttributeConstructorCandidate]()
            // Select each constructor's highest-precedence applicable form first.
            // Rank candidates across constructors by argument conversion specificity, then by form.
            for constructor in constructors {
                let parameters = constructor.GetParameters()
                let invalidParameter = FirstInvalidAttributeConstructorParameter(parameters)
                for desiredForm in Enum.GetValues[AttributeConstructorArgumentForm]() {
                    if !TryMapAttributeConstructorArguments(
                        parameters,
                        attribute.PositionalArguments,
                        desiredForm,
                        out var candidateArguments,
                        out var candidateConversions,
                        out var duplicate,
                        out var conflict,
                        out var isSlotMatch
                    ) {
                        duplicateNamedArgument ??= duplicate
                        positionalConflict ??= conflict
                        if isSlotMatch {
                            if invalidParameter == nil {
                                sawProjectableCandidate = true
                            } else {
                                unsupportedParameter ??= invalidParameter
                            }
                        }
                        continue
                    }
                    if invalidParameter == nil {
                        sawProjectableCandidate = true
                    }
                    candidates.Add(
                        ImportedAttributeConstructorCandidate(
                            constructor,
                            desiredForm,
                            candidateArguments,
                            candidateConversions
                        )
                    )
                    break
                }
            }
            if candidates.Count == 0 {
                if sawProjectableCandidate {
                    unsupportedParameter = nil
                }
                return nil
            }
            unsupportedParameter = nil
            var bestIndex = -1
            for var i = 0; i < candidates.Count; i++ {
                var beatsAll = true
                for var j = 0; j < candidates.Count; j++ {
                    if i == j {
                        continue
                    }
                    if !IsBetterAttributeConstructorCandidate(
                        candidates[i].Conversions,
                        candidates[i].Form,
                        candidates[i].EffectiveArguments.Length,
                        candidates[j].Conversions,
                        candidates[j].Form,
                        candidates[j].EffectiveArguments.Length
                    ) {
                        beatsAll = false
                        break
                    }
                }
                if beatsAll {
                    bestIndex = i
                    break
                }
            }
            if bestIndex < 0 {
                isAmbiguous = true
                return nil
            }
            // Issue #5771: validate the winning constructor's parameter types after overload ranking
            // so a more-specific overload with an invalid ECMA-335 parameter type (such as `int?`
            // ahead of `object`) reports GS0585/CS0181 instead of silently falling back to `object`.
            let winner = candidates[bestIndex]
            if FirstInvalidAttributeConstructorParameter(winner.Constructor.GetParameters()) is {} offendingWinner {
                unsupportedParameter = offendingWinner
                return nil
            }
            effectiveArguments = winner.EffectiveArguments
            return winner.Constructor
        }

        private func ValidateUniqueNamedConstructorArguments(attribute BoundAttribute) {
            let seenNames = HashSet[string](StringComparer.Ordinal)
            for argument in attribute.PositionalArguments {
                if argument.Name is not{} name {
                    continue
                }
                if !seenNames.Add(name) {
                    EmitDiagnosticException.ThrowDiagnostic(
                        argument.Syntax ?? attribute.Syntax,
                        DiagnosticDescriptors.DuplicateNamedArgument,
                        name
                    )
                }
            }
        }

        private func TryMapAttributeConstructorArguments(
            parameters []ParameterInfo,
            arguments ImmutableArray[BoundAttributeArgument],
            desiredForm AttributeConstructorArgumentForm,
            out effective []object?,
            out conversions []AttributeArgumentConversionKind,
            out duplicateNamedArgument BoundAttributeArgument?,
            out positionalConflict BoundAttributeArgument?,
            out isSlotMatch bool
        ) bool {
            effective = Array.Empty[object?]()
            conversions = Array.Empty[AttributeArgumentConversionKind]()
            duplicateNamedArgument = nil
            positionalConflict = nil
            isSlotMatch = false
            let expanded = desiredForm == AttributeConstructorArgumentForm.ParamsExpanded
            let hasParams = parameters.Length > 0 && IsParamsArray(parameters[parameters.Length - 1])
            let fixedCount = if expanded && hasParams {
                parameters.Length - 1
            } else {
                parameters.Length
            }
            if (expanded && !hasParams) || (!expanded && arguments.Length > parameters.Length) {
                return false
            }
            let slots = [parameters.Length]object?
            let filled = [parameters.Length]bool
            let expandedTail = List[BoundAttributeArgument]()
            let slotIndices = [arguments.Length]int32
            let parameterNames = parameters
                .Select((parameter ParameterInfo) -> parameter.Name ?? string.Empty)
                .ToArray()
            let parameterIndexes = Dictionary[string, int32](StringComparer.Ordinal)
            for var i = 0; i < parameters.Length; i++ {
                parameterIndexes[parameters[i].Name ?? string.Empty] = i
            }
            for var i = 0; i < parameters.Length; i++ {
                parameterIndexes.TryAdd(
                    SyntaxFacts.GetEmittedIdentifier(
                        parameters[i].Name ?? string.Empty,
                        IdentifierNameContext.Parameter,
                        parameterNames
                    ),
                    i
                )
            }
            var sawOutOfPositionName = false
            for var sourceIndex = 0; sourceIndex < arguments.Length; sourceIndex++ {
                let argument = arguments[sourceIndex]
                var parameterIndex = sourceIndex
                if argument.Name is {} sourceName {
                    parameterIndex = if parameterIndexes.TryGetValue(sourceName, out var matchedIndex) {
                        matchedIndex
                    } else {
                        -1
                    }
                    sawOutOfPositionName |= parameterIndex != sourceIndex
                } else {
                    if sawOutOfPositionName {
                        return false
                    }
                    if expanded && sourceIndex >= fixedCount {
                        slotIndices[sourceIndex] = -1 - expandedTail.Count
                        expandedTail.Add(argument)
                        continue
                    }
                }
                if parameterIndex < 0 || (expanded && parameterIndex == parameters.Length - 1) {
                    return false
                }
                if parameterIndex >= parameters.Length {
                    positionalConflict = argument
                    return false
                }
                if (filled[parameterIndex]) {
                    if argument.Name != nil && (slots[parameterIndex] is BoundAttributeArgument and {Name: not nil}) {
                        duplicateNamedArgument = argument
                    } else {
                        positionalConflict = argument
                    }
                    return false
                }
                slots[parameterIndex] = argument
                filled[parameterIndex] = true
                slotIndices[sourceIndex] = parameterIndex
            }
            var usedDefault = false
            for var i = 0; i < fixedCount; i++ {
                if !filled[i] {
                    if !TryGetOptionalDefault(parameters[i], out var fallback) {
                        return false
                    }
                    usedDefault = true
                    slots[i] = fallback
                    filled[i] = true
                }
            }
            if !expanded {
                for var i = fixedCount; i < parameters.Length; i++ {
                    if !filled[i] {
                        return false
                    }
                }
                if (desiredForm == AttributeConstructorArgumentForm.Normal && usedDefault) ||
                    (desiredForm == AttributeConstructorArgumentForm.Defaulted && !usedDefault) {
                    return false
                }
            }
            isSlotMatch = true
            let slotConversions = [parameters.Length]AttributeArgumentConversionKind
            for var i = 0; i < fixedCount; i++ {
                if slots[i] is not BoundAttributeArgument supplied {
                    continue
                }
                let conversion = ClassifyAttributeArgumentConversion(
                    supplied.Value,
                    parameters[i].ParameterType,
                    supplied.Type
                )
                if conversion == AttributeArgumentConversionKind.NotApplicable {
                    return false
                }
                slotConversions[i] = conversion
            }
            let argumentConversions = [arguments.Length]AttributeArgumentConversionKind
            if !expanded {
                for var sourceIndex = 0; sourceIndex < arguments.Length; sourceIndex++ {
                    argumentConversions[sourceIndex] = slotConversions[slotIndices[sourceIndex]]
                }
                effective = slots
                conversions = argumentConversions
                return true
            }
            let elementType Type? = parameters[parameters.Length - 1].ParameterType.GetElementType()
            if elementType == nil {
                return false
            }
            let tail = [expandedTail.Count]object?
            let tailConversions = [expandedTail.Count]AttributeArgumentConversionKind
            for var i = 0; i < expandedTail.Count; i++ {
                let argument = expandedTail[i]
                let conversion = ClassifyAttributeArgumentConversion(argument.Value, elementType, argument.Type)
                if conversion == AttributeArgumentConversionKind.NotApplicable {
                    return false
                }
                tail[i] = argument
                tailConversions[i] = conversion
            }
            for var sourceIndex = 0; sourceIndex < arguments.Length; sourceIndex++ {
                let slotIndex = slotIndices[sourceIndex]
                argumentConversions[sourceIndex] = if slotIndex >= 0 {
                    slotConversions[slotIndex]
                } else {
                    tailConversions[-1 - slotIndex]
                }
            }
            let result = [parameters.Length]object?
            for var i = 0; i < fixedCount; i++ {
                result[i] = slots[i]
            }
            result[parameters.Length - 1] = tail
            effective = result
            conversions = argumentConversions
            return true
        }

        private func FirstInvalidAttributeConstructorParameter(parameters []ParameterInfo) ParameterInfo? {
            for parameter in parameters {
                if !IsValidAttributeMemberType(parameter.ParameterType) {
                    return parameter
                }
            }
            return nil
        }

        /// Reads an omitted parameter's default. Uses `RawDefaultValue` rather
        /// than `DefaultValue` because a third-party attribute is routinely
        /// resolved through a (cref:MetadataLoadContext), where the latter
        /// is not available.
        /// @param parameter The omitted parameter.
        /// @param value The value to encode for it.
        /// @returns Whether a writable default exists.
        private func TryGetOptionalDefault(parameter ParameterInfo, out value object?) bool {
            value = nil
            if !parameter.IsOptional {
                return false
            }
            var raw object?
            try {
                raw = parameter.RawDefaultValue
            } catch (ex Exception) when !(ex is OutOfMemoryException) && !(ex is StackOverflowException) {
                // A metadata-loaded parameter whose Constant row cannot be decoded.
                return false
            }
            if (raw is DBNull or Missing) {
                // `[Optional]` with no Constant row. A reference slot takes nil; a
                // value slot has no answer this encoder may invent.
                return !parameter.ParameterType.IsValueType
            }
            value = raw
            return true
        }

        /// Whether a parameter is a genuine `params` array — asked of
        /// `ParamArrayAttribute`, which is the authority, rather than inferred
        /// from the parameter being a one-dimensional array.
        /// @remarks Read through (cref:ParameterInfo.CustomAttributes) and compared by
        /// full name because a third-party attribute is routinely resolved through
        /// a (cref:MetadataLoadContext), where the loaded
        /// `ParamArrayAttribute` is not the executing runtime's and
        /// `GetCustomAttributes(Type, bool)` would not match it.
        /// @param parameter The candidate trailing parameter.
        /// @returns Whether the parameter may absorb trailing arguments.
        private func IsParamsArray(parameter ParameterInfo) bool {
            if !parameter.ParameterType.IsArray || parameter.ParameterType.GetArrayRank() != 1 {
                return false
            }
            try {
                for attribute in parameter.CustomAttributes {
                    if attribute.AttributeType.FullName == "System.ParamArrayAttribute" {
                        return true
                    }
                }
            } catch (ex Exception) when !(ex is OutOfMemoryException) && !(ex is StackOverflowException) {
                // A metadata-loaded parameter whose custom attributes cannot be
                // decoded: treat it as an ordinary array rather than guessing.
                return false
            }
            return false
        }

        /// Decides whether one bound attribute argument may be encoded into one
        /// constructor parameter — the applicability rule that drives constructor
        /// SELECTION, so anything this admits is a call the emitter is willing to
        /// write.
        /// @param supplied The bound constant value.
        /// @param paramType The constructor parameter's CLR type.
        /// @param suppliedType The argument's SOURCE type, when the caller has the
        /// (cref:BoundAttributeArgument) in hand. Only the widened-array arm
        /// consults it; a recursive element check passes `null` because an
        /// element carries no separate bound type.
        /// @returns Whether the value may be encoded into that parameter.
        private func ArgAssignable(
            supplied object?,
            paramType Type,
            suppliedType TypeSymbol? = nil,
            declaredParamType TypeSymbol? = nil
        ) bool -> ClassifyAttributeArgumentConversion(supplied, paramType, suppliedType, declaredParamType) !=
        AttributeArgumentConversionKind.NotApplicable

        /// Classifies an attribute argument conversion so overload resolution prefers exact types over `[]object` and `object` (#4749).
        private func ClassifyAttributeArgumentConversion(
            supplied object?,
            paramType Type,
            suppliedType TypeSymbol? = nil,
            declaredParamType TypeSymbol? = nil
        ) AttributeArgumentConversionKind {
            var paramType = paramType
            let unwrappedSupplied = UnwrapAttributeReferenceNullability(suppliedType)
            let unwrappedDeclared = UnwrapAttributeReferenceNullability(declaredParamType)
            if NullableLifting.GetValueTypeNullableUnderlyingClr(paramType) is {} nullableUnderlying {
                if unwrappedSupplied != nil &&
                    unwrappedSupplied.TryGetStatedNullableUnderlying(out var suppliedUnderlying) {
                    return if supplied == nil {
                        ClassifyTypedNullAttributeArgumentConversion(
                            NormalizeWellKnownType(nullableUnderlying)!!,
                            suppliedUnderlying,
                            unwrappedDeclared
                        )
                    } else if ClassifyAttributeArgumentConversion(
                        supplied,
                        nullableUnderlying,
                        suppliedUnderlying,
                        declaredParamType
                    ) !=
                    AttributeArgumentConversionKind.NotApplicable {
                        AttributeArgumentConversionKind.Exact
                    } else {
                        AttributeArgumentConversionKind.NotApplicable
                    }
                }
                if supplied == nil {
                    if unwrappedSupplied != nil && unwrappedSupplied != TypeSymbol.Null {
                        return AttributeArgumentConversionKind.NotApplicable
                    }
                    return AttributeArgumentConversionKind.UntypedNullToOtherReference
                }
                let underlyingConversion = ClassifyAttributeArgumentConversion(
                    supplied,
                    nullableUnderlying,
                    suppliedType,
                    declaredParamType
                )
                return if underlyingConversion == AttributeArgumentConversionKind.NotApplicable {
                    AttributeArgumentConversionKind.NotApplicable
                } else {
                    AttributeArgumentConversionKind.NullableLift
                }
            }
            // Third-party attributes are commonly resolved through a
            // MetadataLoadContext. Normalize framework types before using CLR
            // assignability so, for example, its System.String matches a runtime
            // string constant.
            paramType = NormalizeWellKnownType(paramType)!!
            let suppliedIsObject = unwrappedSupplied != nil &&
                unwrappedSupplied != TypeSymbol.Null &&
                MetadataTypeSymbolQueries.IsObjectType(unwrappedSupplied)
            // Everything is assignable to System.Object. Compared by name so the
            // check holds for attribute types resolved through a MetadataLoadContext.
            if paramType.FullName == "System.Object" {
                if !IsValidBoxedAttributeValue(supplied, suppliedType) {
                    return AttributeArgumentConversionKind.NotApplicable
                }
                return if suppliedIsObject {
                    AttributeArgumentConversionKind.Exact
                } else {
                    AttributeArgumentConversionKind.ObjectFallback
                }
            }
            if suppliedIsObject || (unwrappedSupplied?.IsStatedNullable == true && paramType.IsValueType) {
                return AttributeArgumentConversionKind.NotApplicable
            }
            if supplied == nil {
                if paramType.IsValueType {
                    return AttributeArgumentConversionKind.NotApplicable
                }
                if unwrappedSupplied != nil && unwrappedSupplied != TypeSymbol.Null {
                    return ClassifyTypedNullAttributeArgumentConversion(paramType, unwrappedSupplied, unwrappedDeclared)
                }
                return ClassifyUntypedNullAttributeArgumentConversion(paramType, unwrappedDeclared)
            }
            if unwrappedDeclared is EnumSymbol declaredEnum {
                return if unwrappedSupplied is EnumSymbol suppliedEnum && suppliedEnum == declaredEnum {
                    AttributeArgumentConversionKind.Exact
                } else {
                    AttributeArgumentConversionKind.NotApplicable
                }
            }
            if TryGetHandleBackedEnumDefinition(unwrappedDeclared, out _) {
                return if DeclarationBinderHandleQueries.AreSameImportedType(unwrappedDeclared, unwrappedSupplied) {
                    AttributeArgumentConversionKind.Exact
                } else {
                    AttributeArgumentConversionKind.NotApplicable
                }
            }
            if GetOneDimensionalArrayElementType(unwrappedDeclared) is EnumSymbol declaredArrayEnum {
                return if GetOneDimensionalArrayElementType(unwrappedSupplied) is EnumSymbol suppliedArrayEnum &&
                    suppliedArrayEnum == declaredArrayEnum {
                    AttributeArgumentConversionKind.Exact
                } else {
                    AttributeArgumentConversionKind.NotApplicable
                }
            }
            let declaredArrayElement = GetOneDimensionalArrayElementType(unwrappedDeclared)
            if TryGetHandleBackedEnumDefinition(declaredArrayElement, out _) {
                let suppliedArrayElement = GetOneDimensionalArrayElementType(unwrappedSupplied)
                return if DeclarationBinderHandleQueries.AreSameImportedType(
                    declaredArrayElement,
                    suppliedArrayElement
                ) {
                    AttributeArgumentConversionKind.Exact
                } else {
                    AttributeArgumentConversionKind.NotApplicable
                }
            }
            if unwrappedSupplied is EnumSymbol || GetOneDimensionalArrayElementType(unwrappedSupplied) is EnumSymbol {
                return AttributeArgumentConversionKind.NotApplicable
            }
            if unwrappedSupplied != nil {
                let suppliedClr = MetadataTypeSymbolQueries.GetLegacyClrTypeOrNull(unwrappedSupplied)
                let suppliedHasMdEnum = TryGetHandleBackedEnumDefinition(unwrappedSupplied, out _)
                let suppliedIsEnum = suppliedHasMdEnum || (suppliedClr != nil && suppliedClr.IsEnumSafe())
                let paramIsEnum = paramType.IsEnumSafe()
                if paramIsEnum != suppliedIsEnum {
                    return AttributeArgumentConversionKind.NotApplicable
                }
                if paramIsEnum &&
                    !(
                        if suppliedHasMdEnum {
                            DeclarationBinderHandleQueries.MatchesReflectionType(
                                unwrappedSupplied,
                                paramType,
                                references: nil
                            )
                        } else {
                            string.Equals(suppliedClr?.FullName, paramType.FullName, StringComparison.Ordinal)
                        }
                    ) {
                    return AttributeArgumentConversionKind.NotApplicable
                }
                let suppliedElementType = GetOneDimensionalArrayElementType(unwrappedSupplied)
                let suppliedElementClr = MetadataTypeSymbolQueries.GetLegacyClrTypeOrNull(suppliedElementType)
                let suppliedElementHasMdEnum = TryGetHandleBackedEnumDefinition(suppliedElementType, out _)
                let suppliedElementIsEnum = suppliedElementHasMdEnum ||
                    (suppliedElementClr != nil && suppliedElementClr.IsEnumSafe())
                let paramElementType = if paramType.IsArray && paramType.GetArrayRank() == 1 {
                    paramType.GetElementType()
                } else {
                    default(Type?)
                }
                let paramElementIsEnum = paramElementType != nil && paramElementType.IsEnumSafe()
                if paramElementIsEnum != suppliedElementIsEnum {
                    return AttributeArgumentConversionKind.NotApplicable
                }
                if paramElementIsEnum &&
                    !(
                        if suppliedElementHasMdEnum {
                            DeclarationBinderHandleQueries.MatchesReflectionType(
                                suppliedElementType,
                                paramElementType!!,
                                references: nil
                            )
                        } else {
                            string.Equals(
                                suppliedElementClr?.FullName,
                                paramElementType?.FullName,
                                StringComparison.Ordinal
                            )
                        }
                    ) {
                    return AttributeArgumentConversionKind.NotApplicable
                }
            }
            if IsObjectArrayType(paramType) {
                if !IsValidBoxedAttributeValue(supplied, suppliedType) {
                    return AttributeArgumentConversionKind.NotApplicable
                }
                if unwrappedSupplied != nil {
                    if !TryGetAttributeEffectiveClrType(
                        GetOneDimensionalArrayElementType(unwrappedSupplied),
                        out var elementClr
                    ) {
                        return AttributeArgumentConversionKind.NotApplicable
                    }
                    let normalizedElement = NormalizeWellKnownType(elementClr)!!
                    if normalizedElement.FullName == "System.Object" {
                        return if paramType.IsInstanceOfType(supplied) {
                            AttributeArgumentConversionKind.Exact
                        } else {
                            AttributeArgumentConversionKind.NotApplicable
                        }
                    }
                    if !normalizedElement.IsValueType {
                        return AttributeArgumentConversionKind.CovariantArray
                    }
                    return AttributeArgumentConversionKind.NotApplicable
                }
                if paramType.IsInstanceOfType(supplied) {
                    return if supplied.GetType().IsSameAs(typeof([]object)) {
                        AttributeArgumentConversionKind.Exact
                    } else {
                        AttributeArgumentConversionKind.CovariantArray
                    }
                }
                return AttributeArgumentConversionKind.NotApplicable
            }
            if paramType.IsInstanceOfType(supplied) {
                return AttributeArgumentConversionKind.Exact
            }
            if supplied is TypeSymbol && paramType.FullName == "System.Type" {
                return AttributeArgumentConversionKind.Exact
            }
            // Issue #4073: `[]Type{typeof(SourceType)}` is carried as an `object[]`,
            // because #3684 had to widen the constant CONTAINER to hold the
            // `TypeSymbol` placeholder a same-compilation `typeof` produces (a
            // `Type[]` cannot). Without this arm the widened container matched no
            // `Type[]` constructor parameter, so the WHOLE attribute was dropped from
            // the assembly with no diagnostic — the array's own elements were never
            // even reached. The blob is written from the SIGNATURE's element type,
            // so the container's element type never leaves the compiler.
            //
            // Review feedback on PR #4087: the container is widened, the SOURCE's
            // array type is not — so the widening is undone by asking
            // `BoundAttributeArgument.Type` what the author actually wrote, and the
            // arm fires only when that element type IS the parameter's. Matching on
            // the container alone made every `object[]` covariant by its current
            // VALUES: `@Names([]object{"x"})` satisfied a `string[]` constructor and
            // the emitter encoded a call the source could not have written. Compared
            // by name rather than by identity because a `/r:` compile resolves the
            // attribute through a `MetadataLoadContext`, so its `System.Type[]` is
            // not the runtime's.
            //
            // The normalized element is bound to a PATTERN LOCAL rather than read
            // inline as a member of the call result. cs2gs migrates this file, and
            // its nullable flow does not honour `[NotNullIfNotNull]`, so the inline
            // form translated to an asserted parenthesized receiver and tripped the
            // redundant-assertion inventory ratchet in
            // `Issue3422RedundantNullForgivenessTranslationTests` — eight permitted,
            // this made nine. The local is the same value: the argument is non-null
            // here, so the helper's `[NotNullIfNotNull]` guarantees a non-null
            // result and the pattern always matches. (Spelled without the token the
            // ratchet counts: that inventory strips comment lines, but a comment
            // quoting the pattern is the #3469 trap and makes every grep-based
            // reading of the migrated tree lie.)
            if paramType.IsArray &&
                paramType.GetArrayRank() == 1 &&
                paramType.GetElementType() is {} parameterElementType &&
                supplied is []object? widenedElements &&
                TryGetAttributeEffectiveClrType(
                    GetOneDimensionalArrayElementType(unwrappedSupplied),
                    out var declaredElementType
                ) &&
                NormalizeWellKnownType(declaredElementType) is {} normalizedElementType &&
                string.Equals(normalizedElementType.FullName, parameterElementType.FullName, StringComparison.Ordinal) {
                for element in widenedElements {
                    if !ArgAssignable(element, parameterElementType) {
                        return AttributeArgumentConversionKind.NotApplicable
                    }
                }
                return AttributeArgumentConversionKind.Exact
            }
            return if IsTriviallyConvertible(supplied.GetType(), paramType) {
                AttributeArgumentConversionKind.Exact
            } else {
                AttributeArgumentConversionKind.NotApplicable
            }
        }

        private func ClassifyTypedNullAttributeArgumentConversion(
            paramType Type,
            unwrappedSupplied TypeSymbol,
            unwrappedDeclared TypeSymbol?
        ) AttributeArgumentConversionKind {
            if GetOneDimensionalArrayElementType(unwrappedDeclared) is EnumSymbol declaredArrayEnum {
                return if GetOneDimensionalArrayElementType(unwrappedSupplied) is EnumSymbol suppliedArrayEnum &&
                    suppliedArrayEnum == declaredArrayEnum {
                    AttributeArgumentConversionKind.Exact
                } else {
                    AttributeArgumentConversionKind.NotApplicable
                }
            }
            let declaredArrayElement = GetOneDimensionalArrayElementType(unwrappedDeclared)
            if TryGetHandleBackedEnumDefinition(declaredArrayElement, out _) {
                let suppliedArrayElement = GetOneDimensionalArrayElementType(unwrappedSupplied)
                return if DeclarationBinderHandleQueries.AreSameImportedType(
                    declaredArrayElement,
                    suppliedArrayElement
                ) {
                    AttributeArgumentConversionKind.Exact
                } else {
                    AttributeArgumentConversionKind.NotApplicable
                }
            }
            let suppliedArrayElement = GetOneDimensionalArrayElementType(unwrappedSupplied)
            if suppliedArrayElement is EnumSymbol {
                return AttributeArgumentConversionKind.NotApplicable
            }
            if TryGetHandleBackedEnumDefinition(suppliedArrayElement, out _) {
                return if paramType.IsArray &&
                    paramType.GetArrayRank() == 1 &&
                    paramType.GetElementType() is {} paramElement &&
                    paramElement.IsEnumSafe() &&
                    DeclarationBinderHandleQueries.MatchesReflectionType(
                        suppliedArrayElement,
                        paramElement,
                        references: nil
                    ) {
                    AttributeArgumentConversionKind.Exact
                } else {
                    AttributeArgumentConversionKind.NotApplicable
                }
            }
            if IsObjectArrayType(paramType) {
                if !TryGetAttributeEffectiveClrType(
                    GetOneDimensionalArrayElementType(unwrappedSupplied),
                    out var elementClr
                ) {
                    return AttributeArgumentConversionKind.NotApplicable
                }
                let normalizedElement = NormalizeWellKnownType(elementClr)!!
                if normalizedElement.FullName == "System.Object" {
                    return AttributeArgumentConversionKind.Exact
                }
                return if !normalizedElement.IsValueType {
                    AttributeArgumentConversionKind.CovariantArray
                } else {
                    AttributeArgumentConversionKind.NotApplicable
                }
            }
            if paramType.IsArray && paramType.GetArrayRank() == 1 && paramType.GetElementType() is {} paramElement {
                return if TryGetAttributeEffectiveClrType(
                    GetOneDimensionalArrayElementType(unwrappedSupplied),
                    out var suppliedElementClr
                ) &&
                    NormalizeWellKnownType(suppliedElementClr) is {} normalizedSuppliedElement &&
                    string.Equals(normalizedSuppliedElement.FullName, paramElement.FullName, StringComparison.Ordinal) {
                    AttributeArgumentConversionKind.Exact
                } else {
                    AttributeArgumentConversionKind.NotApplicable
                }
            }
            return if GetOneDimensionalArrayElementType(unwrappedSupplied) == nil &&
                TryGetAttributeEffectiveClrType(unwrappedSupplied, out var suppliedClr) &&
                NormalizeWellKnownType(suppliedClr) is {} normalizedSupplied &&
                string.Equals(normalizedSupplied.FullName, paramType.FullName, StringComparison.Ordinal) {
                AttributeArgumentConversionKind.Exact
            } else {
                AttributeArgumentConversionKind.NotApplicable
            }
        }

        private func ClassifyUntypedNullAttributeArgumentConversion(
            paramType Type,
            unwrappedDeclared TypeSymbol?
        ) AttributeArgumentConversionKind {
            if IsObjectArrayType(paramType) {
                return AttributeArgumentConversionKind.UntypedNullToObjectArray
            }
            if GetOneDimensionalArrayElementType(unwrappedDeclared) is EnumSymbol ||
                TryGetHandleBackedEnumDefinition(GetOneDimensionalArrayElementType(unwrappedDeclared), out _) {
                return AttributeArgumentConversionKind.UntypedNullToOtherReference
            }
            if paramType.IsArray && paramType.GetArrayRank() == 1 && paramType.GetElementType() is {} elementType {
                let normalizedElement = NormalizeWellKnownType(elementType)!!
                if !normalizedElement.IsValueType && !normalizedElement.IsEnumSafe() {
                    return AttributeArgumentConversionKind.UntypedNullToReferenceArray
                }
            }
            return AttributeArgumentConversionKind.UntypedNullToOtherReference
        }

        private func IsBetterAttributeConstructorCandidate(
            conversionsA []AttributeArgumentConversionKind,
            formA AttributeConstructorArgumentForm,
            parameterCountA int32,
            conversionsB []AttributeArgumentConversionKind,
            formB AttributeConstructorArgumentForm,
            parameterCountB int32
        ) bool {
            var hasStrictlyBetterConversion = false
            for var i = 0; i < conversionsA.Length; i++ {
                let cmp = CompareAttributeArgumentConversions(conversionsA[i], conversionsB[i])
                if cmp > 0 {
                    return false
                }
                if cmp < 0 {
                    hasStrictlyBetterConversion = true
                }
            }
            if hasStrictlyBetterConversion {
                return true
            }
            if formA != formB {
                return int32(formA) < int32(formB)
            }
            return formA == AttributeConstructorArgumentForm.ParamsExpanded && parameterCountA > parameterCountB
        }

        private func CompareAttributeArgumentConversions(
            ka AttributeArgumentConversionKind,
            kb AttributeArgumentConversionKind
        ) int32 {
            if ka == kb {
                return 0
            }
            if ka == AttributeArgumentConversionKind.ObjectFallback {
                return 1
            }
            if kb == AttributeArgumentConversionKind.ObjectFallback {
                return -1
            }
            if ka == AttributeArgumentConversionKind.UntypedNullToReferenceArray &&
                kb == AttributeArgumentConversionKind.UntypedNullToObjectArray {
                return -1
            }
            if kb == AttributeArgumentConversionKind.UntypedNullToReferenceArray &&
                ka == AttributeArgumentConversionKind.UntypedNullToObjectArray {
                return 1
            }
            if (
                ka is AttributeArgumentConversionKind.UntypedNullToReferenceArray or
                    AttributeArgumentConversionKind.UntypedNullToObjectArray or
                    AttributeArgumentConversionKind.UntypedNullToOtherReference
            ) ||
                (
                    kb is AttributeArgumentConversionKind.UntypedNullToReferenceArray or
                        AttributeArgumentConversionKind.UntypedNullToObjectArray or
                        AttributeArgumentConversionKind.UntypedNullToOtherReference
                ) {
                return 0
            }
            return (int32(ka)).CompareTo(int32(kb))
        }

        private func IsObjectArrayType(type Type) bool -> type.IsArray &&
            type.GetArrayRank() == 1 &&
            type.GetElementType()?.FullName == "System.Object"

        private func UnwrapAttributeReferenceNullability(
            type TypeSymbol?
        ) TypeSymbol? -> MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)

        private func GetOneDimensionalArrayElementType(
            type TypeSymbol?
        ) TypeSymbol? -> switch UnwrapAttributeReferenceNullability(type) {
            case slice is SliceTypeSymbol: slice.ElementType
            case array is ArrayTypeSymbol: array.ElementType
            case mdArray is MetadataArrayTypeSymbol when mdArray.IsVector: mdArray.ElementType
            case imp is ImportedTypeSymbol when imp.Type is {IsSZArray: true} szClr &&
                szClr.GetElementType() is {} elemClr: TypeSymbol.FromClrTypeWithoutNullability(
                    elemClr,
                    NullabilityFreeReason.TypeStructure
                )
            default: default(TypeSymbol?)
        }

        /// Returns the executing runtime's (cref:Type) for well-known
        /// core-library types (primitives, string, object, Type, and single-rank
        /// arrays thereof) so that the reference-equality dispatch in
        /// (cref:WriteCustomAttributeFixedArg) works even when the attribute
        /// was resolved through a (cref:MetadataLoadContext). Unknown types
        /// are returned unchanged.
        @return: NotNullIfNotNull("t")
        private func NormalizeWellKnownType(t Type?) Type? {
            if t == nil {
                return nil
            }
            if t.IsArray && t.GetArrayRank() == 1 {
                let element = NormalizeWellKnownType(t.GetElementType()!!)
                return element!!.MakeArrayType()
            }
            let byName Type? = Type.GetType(t.FullName ?? string.Empty)
            return byName ?? t
        }

        private func IsTriviallyConvertible(from Type, to Type) bool {
            if from == to {
                return true
            }
            if to.IsEnum {
                return from == GetEnumUnderlyingTypeSafe(to)
            }
            if from.IsArray && to.IsArray && from.GetArrayRank() == 1 && to.GetArrayRank() == 1 {
                return IsTriviallyConvertible(from.GetElementType()!!, to.GetElementType()!!)
            }
            return false
        }

        private func GetSerializedTypeName(t Type) string {
            // ECMA-335 II.23.3 + I.8.5.2: the canonical serialised form is the
            // assembly-qualified name; types from mscorlib / System.Private.CoreLib
            // may omit the assembly portion. We always emit the assembly-qualified
            // form so the consumer can unambiguously rebind the type.
            return t.AssemblyQualifiedName ?? t.FullName ?? t.Name
        }

        private func AppendNameSuffix(parts(Name string, Assembly string), suffix string)(
            Name string,
            Assembly string
        ) -> (parts.Name + suffix, parts.Assembly)

        /// Issue #4095: joins a nested type's enclosing vector to its own, in the
        /// order the emitted GenericParam rows declare them, tolerating either side
        /// being an uninitialized (cref:ImmutableArray{T}).
        /// @param enclosing Arguments supplied by the containing types.
        /// @param own Arguments declared by the nested type itself.
        /// @returns The flattened instantiation vector.
        private func Flatten(enclosing ImmutableArray[TypeSymbol], own ImmutableArray[TypeSymbol]) ImmutableArray[
            TypeSymbol
        ] {
            let head = if enclosing.IsDefault {
                ImmutableArray[TypeSymbol].Empty
            } else {
                enclosing
            }
            return if own.IsDefaultOrEmpty {
                head
            } else {
                head.AddRange(own)
            }
        }

        internal func GetMetadataTypeName(type TypeSymbol) string {
            var packageName string
            var containingType TypeSymbol?
            var arity int32
            switch type {
                case structType is StructSymbol {
                    packageName = structType.PackageName
                    containingType = structType.ContainingType
                    // ADR-0087 §3 R1 / issue #2916: a nested TypeDef's backtick
                    // suffix counts only the parameters DECLARED at that level,
                    // while its GenericParam rows carry the flattened
                    // enclosing-plus-own vector that `TypeParameters` holds. Issue
                    // #4095: reading the flattened length here named
                    // `Outer[Status].Inner` as `P.Outer`1+Inner`1`, which the
                    // emitted metadata does not declare, so the attribute could no
                    // longer be decoded at all. This is the same expression
                    // `TypeDefEmitter.EmitStructTypeDefinition` uses to choose the
                    // name, so the two cannot drift again.
                    arity = if structType.Declaration == nil {
                        structType.TypeParameters.Length
                    } else {
                        structType.Declaration!!.TypeParameterList?.Parameters.Count ?? 0
                    }
                }
                case interfaceType is InterfaceSymbol {
                    packageName = interfaceType.PackageName
                    containingType = interfaceType.ContainingType
                    arity = (interfaceType.Definition ?? interfaceType).DeclaredTypeParameters.Length
                }
                case enumType is EnumSymbol {
                    packageName = enumType.PackageName
                    containingType = enumType.ContainingType
                    arity = 0
                }
                case delegateType is DelegateTypeSymbol {
                    packageName = delegateType.PackageName
                    containingType = nil
                    arity = delegateType.TypeParameters.Length
                }
                default {
                    return type.Name
                }
            }
            let name = if arity == 0 {
                type.Name
            } else {
                type.Name + "`" + arity.ToString()
            }
            if containingType != nil {
                return GetMetadataTypeName(containingType) + "+" + name
            }
            return if string.IsNullOrEmpty(packageName) {
                name
            } else {
                packageName + "." + name
            }
        }

        /// Returns the underlying primitive type of an enum in a way that works for
        /// types loaded through a (cref:MetadataLoadContext). The BCL helper
        /// (cref:Enum.GetUnderlyingType(Type)) requires a runtime
        /// (cref:Type) and throws (cref:NotSupportedException) for
        /// metadata-loaded types (issue #418 / P1-8), which surfaces as an emit-time
        /// crash in the custom-attribute blob writer whenever an attribute argument
        /// is an enum defined in a referenced (non-BCL) package.
        /// @remarks Per ECMA-335 II.14.3 every enum is laid out as a class containing a
        /// single instance field named `value__` whose type is the underlying
        /// primitive (e.g. (cref:int)). Reading that field's type works
        /// uniformly for runtime and metadata-loaded types. The result is then
        /// normalized to the executing runtime's (cref:Type) so that the
        /// reference-equality dispatch in the blob writers matches.
        private func GetEnumUnderlyingTypeSafe(enumType Type) Type {
            let valueField = enumType.GetField(
                "value__",
                BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic
            )
            let fieldType Type? = valueField?.FieldType
            if fieldType == nil {
                // Defensive fallback: a malformed enum without value__ would be
                // invalid metadata, but treating it as int32 keeps the writer
                // robust rather than crashing during emit.
                return typeof(int32)
            }
            return NormalizeWellKnownType(fieldType)!!
        }

        private func TryResolveNamedMember(
            attributeType Type,
            argument BoundAttributeArgument,
            @NotNullWhen(true) out member MemberInfo?,
            @NotNullWhen(true) out metadataName string?
        ) bool {
            let emittedName = Invariant.Required(
                argument.Name,
                "a named attribute argument always has a member name",
                expression: "argument.Name"
            )
            let members = attributeType
                .GetMembers(BindingFlags.Public | BindingFlags.Instance)
                .Where(
                    (candidate MemberInfo) -> (
                        candidate is PropertyInfo property &&
                            property.SetMethod?.IsPublic == true &&
                            property.GetIndexParameters().Length == 0
                    ) ||
                        candidate is FieldInfo &&
                        candidate.IsInitOnly == false &&
                        candidate.IsLiteral == false
                )
                .ToArray()
            let memberNames = members
                .Select((candidate MemberInfo) -> candidate.Name)
                .Distinct(StringComparer.Ordinal)
                .ToArray()
            member = members.FirstOrDefault((candidate MemberInfo) -> candidate.Name == emittedName) ??
                members.FirstOrDefault(
                    (candidate MemberInfo) -> SyntaxFacts.GetEmittedIdentifier(
                        candidate.Name,
                        IdentifierNameContext.General,
                        memberNames
                    ) == emittedName
                )
            metadataName = member?.Name
            return member != nil
        }

        private func IsValidBoxedAttributeValue(supplied object?, suppliedType TypeSymbol? = nil) bool {
            if supplied is BoundAttributeArgument wrapped {
                return IsValidBoxedAttributeValue(wrapped.Value, wrapped.Type)
            }
            let unwrappedType = UnwrapAttributeReferenceNullability(suppliedType)
            if unwrappedType != nil &&
                unwrappedType != TypeSymbol.Null &&
                !DeclarationBinder.IsValidAttributeParameterType(unwrappedType) {
                return false
            }
            if supplied == nil || supplied is Type || supplied is TypeSymbol {
                return true
            }
            if EmitMetadataHelpers.IsEnumType(unwrappedType) {
                return TryGetAttributeParameterWriteType(unwrappedType, out _) &&
                    IsValidBoxedAttributeValue(supplied, nil)
            }
            if supplied is Array array {
                let arrayType = supplied.GetType()
                if !arrayType.IsArray || arrayType.GetArrayRank() != 1 {
                    return false
                }
                let declaredElementType = GetOneDimensionalArrayElementType(unwrappedType)
                if declaredElementType != nil && !DeclarationBinder.IsValidAttributeParameterType(declaredElementType) {
                    return false
                }
                let runtimeElementType = arrayType.GetElementType()!!
                if declaredElementType is not EnumSymbol &&
                    !TryGetHandleBackedEnumDefinition(declaredElementType, out _) &&
                    !IsValidAttributeMemberScalarType(runtimeElementType) {
                    return false
                }
                for var i = 0; i < array.Length; i++ {
                    let element = array.GetValue(i)
                    let elementType = if element is BoundAttributeArgument {
                        default(TypeSymbol?)
                    } else {
                        declaredElementType
                    }
                    if !IsValidBoxedAttributeValue(element, elementType) {
                        return false
                    }
                }
                return true
            }
            let runtimeType = supplied.GetType()
            return runtimeType.IsEnum ||
                (
                    !runtimeType.IsSameAs(typeof(nint)) &&
                        !runtimeType.IsSameAs(typeof(nuint)) &&
                        (runtimeType.IsPrimitive || runtimeType.IsSameAs(typeof(string)))
                )
        }

        private func IsValidAttributeMemberType(type Type) bool {
            if type.IsArray {
                return type.GetArrayRank() == 1 &&
                    type.GetElementType() is {} elementType &&
                    IsValidAttributeMemberScalarType(elementType)
            }
            return IsValidAttributeMemberScalarType(type)
        }

        private func IsValidAttributeMemberScalarType(type Type) bool -> type.IsEnum ||
            (
                !type.IsSameAs(typeof(nint)) &&
                    !type.IsSameAs(typeof(nuint)) &&
                    (
                        type.IsPrimitive ||
                            type.IsSameAs(typeof(string)) ||
                            type.IsSameAs(typeof(Type)) ||
                            type.IsSameAs(typeof(object))
                    )
            )

        private func WriteCustomAttributeFieldOrPropertyType(bb BlobBuilder, t Type) {
            // ECMA-335 II.23.3 — element-type byte for a FIELD/PROPERTY tag.
            if t.IsSameAs(typeof(bool)) {
                bb.WriteByte(0x02)
            } else if t.IsSameAs(typeof(char)) {
                bb.WriteByte(0x03)
            } else if t.IsSameAs(typeof(int8)) {
                bb.WriteByte(0x04)
            } else if t.IsSameAs(typeof(uint8)) {
                bb.WriteByte(0x05)
            } else if t.IsSameAs(typeof(int16)) {
                bb.WriteByte(0x06)
            } else if t.IsSameAs(typeof(uint16)) {
                bb.WriteByte(0x07)
            } else if t.IsSameAs(typeof(int32)) {
                bb.WriteByte(0x08)
            } else if t.IsSameAs(typeof(uint32)) {
                bb.WriteByte(0x09)
            } else if t.IsSameAs(typeof(int64)) {
                bb.WriteByte(0x0A)
            } else if t.IsSameAs(typeof(uint64)) {
                bb.WriteByte(0x0B)
            } else if t.IsSameAs(typeof(float32)) {
                bb.WriteByte(0x0C)
            } else if t.IsSameAs(typeof(float64)) {
                bb.WriteByte(0x0D)
            } else if t.IsSameAs(typeof(string)) {
                bb.WriteByte(0x0E)
            } else if t.IsSameAs(typeof(Type)) {
                // 0x50 — System.Type (no payload byte; the FixedArg holds the SerString).
                bb.WriteByte(0x50)
            } else if t.IsSameAs(typeof(object)) {
                // 0x51 — boxed object. The FixedArg writer prefixes the runtime
                // type tag and value when emitting the argument body.
                bb.WriteByte(0x51)
            } else if t.IsArray && t.GetArrayRank() == 1 {
                // 0x1D SZARRAY followed by the element type's FieldOrPropType byte.
                bb.WriteByte(0x1D)
                WriteCustomAttributeFieldOrPropertyType(bb, t.GetElementType()!!)
            } else if t.IsEnum {
                // 0x55 then serialised type name (assembly-qualified).
                bb.WriteByte(0x55)
                bb.WriteSerializedString(GetSerializedTypeName(t))
            } else {
                // Fallback to STRING.
                bb.WriteByte(0x0E)
            }
        }
    }
}
