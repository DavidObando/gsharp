// <copyright file="ClrInterfaceClosure.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

/// The imported CLR interfaces a G# type's metadata lists: every declared CLR
/// interface followed by its transitive base interfaces, as csc emits them
/// (issue #4601). It is the single source for both the type's
/// `InterfaceImpl` rows and the `MethodImpl` rows of the
/// interfaces' static-virtual slots (issue #4614), so the two can never
/// disagree about which interfaces the type implements.
/// @remarks Each interface is keyed on its emitted metadata identity, so it appears
/// once and two distinct interfaces are never conflated. Concrete interfaces
/// use the assembly-qualified comparer the emitter's own TypeRef/TypeSpec
/// token caches use (a same-named interface from another assembly is a
/// different interface). Symbolic generic ones (`IList[Shape]`,
/// `IList[T]`) use the bytes of their TypeSpec signature (a display name
/// would conflate `Shape` with `Outer.Shape`).
internal class ClrInterfaceClosure {
    private let signatures SignatureEncoder?
    private let concreteKeys HashSet[Type] = HashSet[Type](TypeIdentityComparer.Instance)
    private let symbolicKeys HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let entries List[(Symbolic TypeSymbol?, Concrete Type?, AnnotationType TypeSymbol?)] = List[
        (Symbolic TypeSymbol?, Concrete Type?, AnnotationType TypeSymbol?)
    ]()
    private let symbolEntries List[TypeSymbol] = List[TypeSymbol]()

    private init(signatures SignatureEncoder?) {
        this.signatures = signatures
    }

    /// Gets the interfaces in emission order. Exactly one of each entry's two
    /// positions is set: `Symbolic` for a generic interface closed over
    /// G# types (emitted through its symbolic TypeSpec), `Concrete`
    /// otherwise.
    prop Entries IReadOnlyList[(Symbolic TypeSymbol?, Concrete Type?, AnnotationType TypeSymbol?)] -> this.entries

    /// Gets the handle-backed interface symbols in deterministic emission order
    /// when built via (cref:BuildFromSymbols) (ADR-0209 PR 5).
    prop SymbolEntries IReadOnlyList[TypeSymbol] -> this.symbolEntries

    /// Adds a concrete interface unless it is already present.
    /// @param iface The interface.
    /// @param annotationType The symbolic interface carrying nullability annotations, if any.
    /// @returns `true` when it was added.
    func TryAddConcrete(iface Type, annotationType TypeSymbol? = nil) bool {
        if !this.concreteKeys.Add(iface) {
            return false
        }
        this.entries.Add((nil, iface, annotationType))
        return true
    }

    /// Adds a symbolic generic interface unless one with the same TypeSpec
    /// signature is already present.
    /// @param iface The interface.
    /// @returns `true` when it was added.
    func TryAddSymbolic(iface TypeSymbol) bool {
        let signature = BlobBuilder()
        this.signatures!!.EncodeTypeSymbol(BlobEncoder(signature).TypeSpecificationSignature(), iface)
        if !this.symbolicKeys.Add(Convert.ToBase64String(signature.ToArray())) {
            return false
        }
        this.entries.Add((iface, nil, iface))
        return true
    }

    /// Adds a handle-backed interface symbol unless an interface with the same
    /// emitted metadata identity is already present (ADR-0209 PR 5).
    func TryAddMetadataInterface(
        set ReferenceImageSet,
        iface TypeSymbol,
        symbolEmitter MetadataSymbolEmitter? = nil,
        context CompilationImportContext? = nil
    ) bool {
        if MetadataTypeKeys.ContainsMissing(iface) {
            return false
        }
        let structural = MetadataAssignability.UnwrapStructural(set, iface)
        if !MetadataAssignability.IsInterfaceType(structural) {
            return false
        }
        if symbolEmitter != nil {
            let signature = BlobBuilder()
            symbolEmitter.EncodeType(BlobEncoder(signature).TypeSpecificationSignature(), structural, applyRemaps: true)
            if !this.symbolicKeys.Add(Convert.ToBase64String(signature.ToArray())) {
                return false
            }
        } else {
            let effectiveContext = context ?? CompilationImportContext(set)
            let normalized = NormalizeForEmittedMetadataIdentity(set, structural, effectiveContext)
            for existing in this.symbolEntries {
                let normalizedExisting = NormalizeForEmittedMetadataIdentity(
                    set,
                    MetadataAssignability.UnwrapStructural(set, existing),
                    effectiveContext
                )
                if MetadataAssignability.AreStructurallyEqual(set, normalizedExisting, normalized, effectiveContext) {
                    return false
                }
            }
        }
        this.symbolEntries.Add(iface)
        return true
    }

    private func NormalizeForEmittedMetadataIdentity(
        set ReferenceImageSet,
        type TypeSymbol,
        context CompilationImportContext
    ) TypeSymbol {
        var current = MetadataAssignability.UnwrapStructural(set, type)
        if MetadataAssignability.TryGetValueNullableUnderlying(set, current, out var valUnderlying) {
            return NullableTypeSymbol.Get(NormalizeForEmittedMetadataIdentity(set, valUnderlying!!, context))
        }
        // Project all source-level composite shapes (FunctionTypeSymbol, TupleTypeSymbol, MapTypeSymbol,
        // SequenceTypeSymbol, AsyncSequenceTypeSymbol, ChannelTypeSymbol) onto their emitted metadata
        // representation before recursively normalizing type arguments.
        if MetadataTypeSubstitution.TryProjectToMetadataShape(set, current, out var projected, context) &&
            projected != nil &&
            !object.ReferenceEquals(projected, current) {
            return NormalizeForEmittedMetadataIdentity(set, projected, context)
        }
        if current is ArrayTypeSymbol fixedArr {
            return context.GetArray(NormalizeForEmittedMetadataIdentity(set, fixedArr.ElementType, context))
        }
        if current is SliceTypeSymbol slice {
            return context.GetArray(NormalizeForEmittedMetadataIdentity(set, slice.ElementType, context))
        }
        if current is MetadataArrayTypeSymbol mdArr {
            let normElem = NormalizeForEmittedMetadataIdentity(set, mdArr.ElementType, context)
            return if mdArr.IsVector {
                context.GetArray(normElem)
            } else {
                context.GetNonVectorArray(normElem)
            }
        }
        if current is RectangularArrayTypeSymbol rect {
            return RectangularArrayTypeSymbol.Get(
                NormalizeForEmittedMetadataIdentity(set, rect.ElementType, context),
                rect.Rank
            )
        }
        if current is PointerTypeSymbol ptr {
            return PointerTypeSymbol.Get(NormalizeForEmittedMetadataIdentity(set, ptr.PointeeType, context))
        }
        if current is ByRefTypeSymbol byRef {
            return ByRefTypeSymbol.Get(NormalizeForEmittedMetadataIdentity(set, byRef.PointeeType, context))
        }
        if current is ConstructedMetadataTypeSymbol constructed {
            let builder = System
                .Collections
                .Immutable
                .ImmutableArray
                .CreateBuilder[TypeSymbol](constructed.TypeArguments.Length)
            for arg in constructed.TypeArguments {
                builder.Add(NormalizeForEmittedMetadataIdentity(set, arg, context))
            }
            return context.GetConstructed(constructed.Definition, builder.MoveToImmutable())
        }
        if current is MetadataFunctionPointerTypeSymbol mdFnPtr {
            let builder = System
                .Collections
                .Immutable
                .ImmutableArray
                .CreateBuilder[TypeSymbol](mdFnPtr.ParameterTypes.Length)
            for p in mdFnPtr.ParameterTypes {
                builder.Add(NormalizePreservingModifiers(set, p, context))
            }
            let normRet = NormalizePreservingModifiers(set, mdFnPtr.ReturnType, context)
            return MetadataFunctionPointerTypeSymbol(
                mdFnPtr.Header,
                mdFnPtr.RequiredParameterCount,
                normRet,
                builder.MoveToImmutable(),
                mdFnPtr.OwnerImageSet,
                mdFnPtr.IsCompilationOwned
            )
        }
        if current is FunctionPointerTypeSymbol fnPtr {
            let builder = System
                .Collections
                .Immutable
                .ImmutableArray
                .CreateBuilder[TypeSymbol](fnPtr.ParameterTypes.Length)
            for p in fnPtr.ParameterTypes {
                builder.Add(NormalizeForEmittedMetadataIdentity(set, p, context))
            }
            let normParams = builder.MoveToImmutable()
            let normRet = NormalizeForEmittedMetadataIdentity(set, fnPtr.ReturnType, context)
            return if fnPtr.IsManaged {
                FunctionPointerTypeSymbol.GetManaged(normParams, normRet)
            } else if fnPtr.IsUnmanagedExtended {
                FunctionPointerTypeSymbol.GetUnmanagedExtended(
                    fnPtr.UnmanagedConventions,
                    fnPtr.UnmanagedConventionClrTypes,
                    normParams,
                    normRet
                )
            } else {
                FunctionPointerTypeSymbol.Get(fnPtr.CallingConvention, normParams, normRet)
            }
        }
        if current is FunctionTypeSymbol fn {
            let builder = System
                .Collections
                .Immutable
                .ImmutableArray
                .CreateBuilder[TypeSymbol](fn.ParameterTypes.Length)
            for p in fn.ParameterTypes {
                builder.Add(NormalizeForEmittedMetadataIdentity(set, p, context))
            }
            let normRet = if fn.ReturnType != nil {
                NormalizeForEmittedMetadataIdentity(set, fn.ReturnType, context)
            } else {
                default(TypeSymbol?)
            }
            return FunctionTypeSymbol.Get(builder.MoveToImmutable(), fn.IsVariadic, normRet)
        }
        if current is TupleTypeSymbol tuple {
            let builder = System
                .Collections
                .Immutable
                .ImmutableArray
                .CreateBuilder[TypeSymbol](tuple.ElementTypes.Length)
            for elem in tuple.ElementTypes {
                builder.Add(NormalizeForEmittedMetadataIdentity(set, elem, context))
            }
            return TupleTypeSymbol.Get(builder.MoveToImmutable())
        }
        if current is MapTypeSymbol mapType {
            return MapTypeSymbol.Get(
                NormalizeForEmittedMetadataIdentity(set, mapType.KeyType, context),
                NormalizeForEmittedMetadataIdentity(set, mapType.ValueType, context)
            )
        }
        if current is SequenceTypeSymbol seq {
            return SequenceTypeSymbol.Get(NormalizeForEmittedMetadataIdentity(set, seq.ElementType, context))
        }
        if current is AsyncSequenceTypeSymbol aseq {
            return AsyncSequenceTypeSymbol.Get(NormalizeForEmittedMetadataIdentity(set, aseq.ElementType, context))
        }
        if current is ChannelTypeSymbol ch {
            return ChannelTypeSymbol.Get(
                NormalizeForEmittedMetadataIdentity(set, ch.ElementType, context),
                ch.Direction
            )
        }
        if current is StructSymbol structSym &&
            (!structSym.EnclosingTypeArguments.IsDefaultOrEmpty || !structSym.TypeArguments.IsDefaultOrEmpty) {
            return StructSymbol.ConstructNestedGeneric(
                structSym.Definition ?? structSym,
                NormalizeTypeArguments(set, structSym.EnclosingTypeArguments, context),
                NormalizeTypeArguments(set, structSym.TypeArguments, context)
            )!!
        }
        if current is InterfaceSymbol ifaceSym &&
            (!ifaceSym.EnclosingTypeArguments.IsDefaultOrEmpty || !ifaceSym.TypeArguments.IsDefaultOrEmpty) {
            return InterfaceSymbol.ConstructNestedGeneric(
                ifaceSym.Definition ?? ifaceSym,
                NormalizeTypeArguments(set, ifaceSym.EnclosingTypeArguments, context),
                NormalizeTypeArguments(set, ifaceSym.TypeArguments, context)
            )!!
        }
        if current is EnumSymbol enumSym && !enumSym.EnclosingTypeArguments.IsDefaultOrEmpty {
            return EnumSymbol.ConstructNested(
                enumSym.Definition ?? enumSym,
                NormalizeTypeArguments(set, enumSym.EnclosingTypeArguments, context)
            )!!
        }
        if current is DelegateTypeSymbol delegateSym && !delegateSym.TypeArguments.IsDefaultOrEmpty {
            return DelegateTypeSymbol.Construct(
                delegateSym.Definition ?? delegateSym,
                NormalizeTypeArguments(set, delegateSym.TypeArguments, context)
            )!!
        }
        return current
    }

    private func NormalizePreservingModifiers(
        set ReferenceImageSet,
        type TypeSymbol,
        context CompilationImportContext
    ) TypeSymbol {
        if type is MetadataModifiedTypeSymbol modified {
            let normInner = NormalizeForEmittedMetadataIdentity(set, modified.Unmodified, context)
            return MetadataModifiedTypeSymbol(
                normInner,
                modified.Modifiers,
                modified.OwnerImageSet,
                modified.IsCompilationOwned
            )
        }
        return NormalizeForEmittedMetadataIdentity(set, type, context)
    }

    private func NormalizeTypeArguments(
        set ReferenceImageSet,
        args System.Collections.Immutable.ImmutableArray[TypeSymbol],
        context CompilationImportContext
    ) System
        .Collections
        .Immutable
        .ImmutableArray[TypeSymbol] {
        if args.IsDefaultOrEmpty {
            return args
        }
        let builder = System.Collections.Immutable.ImmutableArray.CreateBuilder[TypeSymbol](args.Length)
        for arg in args {
            builder.Add(NormalizeForEmittedMetadataIdentity(set, arg, context))
        }
        return builder.MoveToImmutable()
    }

    private func AddSingle(iface TypeSymbol) bool {
        if MemberLookup.TryGetSymbolicClrGenericInterface(iface, out _, out _) {
            return this.TryAddSymbolic(iface)
        }
        if iface.ClrType is Type clrIface {
            return this.TryAddConcrete(clrIface, iface)
        }
        return false
    }

    shared {
        /// Builds the closure of [`type`](paramref)'s declared CLR
        /// interfaces.
        /// @param type The G# type being emitted.
        /// @param signatures The emitter's signature encoder (symbolic keys).
        /// @returns The closure.
        func Build(type StructSymbol, signatures SignatureEncoder) ClrInterfaceClosure {
            let closure = ClrInterfaceClosure(signatures)
            if type.ImplementedClrInterfaces.IsDefaultOrEmpty {
                return closure
            }
            let pending = Queue[TypeSymbol]()
            for declared in type.ImplementedClrInterfaces {
                if declared != nil && closure.AddSingle(declared) {
                    pending.Enqueue(declared)
                }
            }
            while pending.Count > 0 {
                let current = pending.Dequeue()
                for rel in MemberLookup.GetClrRelationshipTypeSymbols(current) {
                    if rel.ClrType is {IsInterface: true} && closure.AddSingle(rel) {
                        pending.Enqueue(rel)
                    }
                }
            }
            return closure
        }

        /// Builds the transitive closure of handle-backed CLR interface symbols in deterministic
        /// breadth-first metadata table order without touching `Type.GetInterfaces()` or
        /// `MakeGenericType` (ADR-0209 PR 5, Q5).
        func BuildFromSymbols(
            set ReferenceImageSet,
            declaredInterfaces System.Collections.Immutable.ImmutableArray[TypeSymbol],
            symbolEmitter MetadataSymbolEmitter? = nil,
            context CompilationImportContext? = nil
        ) ClrInterfaceClosure {
            let closure = ClrInterfaceClosure(nil)
            if declaredInterfaces.IsDefaultOrEmpty {
                return closure
            }
            let pending = Queue[TypeSymbol]()
            for declared in declaredInterfaces {
                if declared != nil && closure.TryAddMetadataInterface(set, declared, symbolEmitter, context) {
                    pending.Enqueue(declared)
                }
            }
            while pending.Count > 0 {
                let current = MetadataAssignability.UnwrapStructural(set, pending.Dequeue())
                if current is MetadataTypeSymbol mdIface {
                    for direct in mdIface.Interfaces {
                        if closure.TryAddMetadataInterface(set, direct, symbolEmitter, context) {
                            pending.Enqueue(direct)
                        }
                    }
                } else if current is ConstructedMetadataTypeSymbol constructedIface {
                    let typeMap = MetadataTypeMap.ForType(constructedIface.Definition, constructedIface.TypeArguments)
                    for direct in constructedIface.Definition.Interfaces {
                        let substituted = MetadataTypeSubstitution.Substitute(set, direct, typeMap, context)
                        if closure.TryAddMetadataInterface(set, substituted, symbolEmitter, context) {
                            pending.Enqueue(substituted)
                        }
                    }
                } else {
                    for transitive in MetadataAssignability.GetAllInterfaces(set, current, context) {
                        if closure.TryAddMetadataInterface(set, transitive, symbolEmitter, context) {
                            pending.Enqueue(transitive)
                        }
                    }
                }
            }
            return closure
        }
    }
}
