// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection
import System.Runtime.CompilerServices

/// Per-compilation thread-safe memo for settled native-protocol reachability queries during body
/// binding. Anonymous/rich-anonymous structs are never memoized because their capture fields can be
/// populated during body binding.
internal class NativeProtocolBodyMemo {
    internal let Saved ConcurrentDictionary[TypeSymbol, bool] = ConcurrentDictionary[TypeSymbol, bool]()
    internal let Any ConcurrentDictionary[TypeSymbol, bool] = ConcurrentDictionary[TypeSymbol, bool]()
}

/// Restores the previous thread-local body-binding memo when disposed.
internal class NativeProtocolBodyMemoScope : IDisposable {
    private var previous NativeProtocolBodyMemo?
    private let previousHits int64
    private let previousWalks int64
    private let isActive bool
    private var disposed bool

    internal init(previous NativeProtocolBodyMemo?, previousHits int64, previousWalks int64, isActive bool) {
        this.previous = previous
        this.previousHits = previousHits
        this.previousWalks = previousWalks
        this.isActive = isActive
    }

    func Dispose() {
        if !disposed {
            disposed = true
            NativeProtocolSafety.RestoreSharedBodyMemo(previous, previousHits, previousWalks, isActive)
            previous = nil
        }
    }
}

internal shared class NativeProtocolSafety {
    // Immutable per-symbol protocol cache for imported interfaces, GC-reclaimable with the symbol (ADR-0209 §11).
    private let importedProtocolCache ConditionalWeakTable[TypeSymbol, StrongBox[bool]] = ConditionalWeakTable[
        TypeSymbol,
        StrongBox[bool]
    ]()

    // The whole-program safety pass asks the same two questions about the same few
    // types for every bound expression (issue #5197). Each answer is a finite walk
    // that depends only on declarations, which are complete by then, so the pass
    // keeps its answers for the span of one run. Outside a run (binding, emit) the
    // memo is absent and every query walks, as before. Thread-static, so concurrent
    // compilations never share it.
    @ThreadStatic
    private var memoSaved Dictionary[TypeSymbol, bool]?

    @ThreadStatic
    private var memoAny Dictionary[TypeSymbol, bool]?

    @ThreadStatic
    private var memoProtocol Dictionary[TypeSymbol, bool]?

    @ThreadStatic
    private var activeBodyMemo NativeProtocolBodyMemo?

    @ThreadStatic
    private var bodyWalkVisited List[TypeSymbol]?

    @ThreadStatic
    private var bodyWalkTouchedVolatile bool

    @ThreadStatic
    private var bodyMemoHits int64

    @ThreadStatic
    private var bodyMemoWalks int64

    // Every entry of one top-level walk (a type may appear more than once), so a
    // walk that finds nothing can record each of them as protocol-free (issue #5201).
    @ThreadStatic
    private var walkVisited List[TypeSymbol]?

    @ThreadStatic
    private var memoDepth int32

    // Hits are tallied in plain thread-static fields and published once when the
    // outermost pass ends: a named counter costs a dictionary update, which is
    // too much for a path that runs once per bound expression.
    @ThreadStatic
    private var memoHits int64

    @ThreadStatic
    private var memoWalks int64

    @ThreadStatic
    private var memoPruned int64

    @ThreadStatic
    private var memoEntered int64

    internal prop CurrentSharedBodyMemo NativeProtocolBodyMemo? -> activeBodyMemo

    internal func CreateSharedBodyMemo() NativeProtocolBodyMemo -> NativeProtocolBodyMemo()

    internal func EnterSharedBodyMemo(memo NativeProtocolBodyMemo?) IDisposable {
        let previous = activeBodyMemo
        let prevHits = bodyMemoHits
        let prevWalks = bodyMemoWalks
        activeBodyMemo = memo
        if memo != nil {
            bodyMemoHits = 0
            bodyMemoWalks = 0
        }
        return NativeProtocolBodyMemoScope(previous, prevHits, prevWalks, memo != nil)
    }

    internal func RestoreSharedBodyMemo(
        previous NativeProtocolBodyMemo?,
        previousHits int64,
        previousWalks int64,
        publish bool
    ) {
        if publish {
            if bodyMemoHits > 0 {
                CompilationMeasurements.Count("nativeprotocol.body-memo-hits", bodyMemoHits)
            }
            if bodyMemoWalks > 0 {
                CompilationMeasurements.Count("nativeprotocol.body-memo-walks", bodyMemoWalks)
            }
        }
        activeBodyMemo = previous
        bodyMemoHits = previousHits
        bodyMemoWalks = previousWalks
    }

    private func IsVolatileAnonymousStruct(aggregate StructSymbol) bool {
        let definition = aggregate.Definition ?? aggregate
        return definition.IsAnonymousLiteral || definition.Declaration?.IsSynthesizedRichAnonymousObject == true
    }

    // Re-entrant: only the outermost Begin installs the memo and only the
    // matching outermost End drops it, so a nested pass cannot clear the outer
    // pass's answers. Callers pair them in try/finally.
    internal func BeginMemo() {
        if memoDepth == 0 {
            memoSaved = Dictionary[TypeSymbol, bool]()
            memoAny = Dictionary[TypeSymbol, bool]()
            memoProtocol = Dictionary[TypeSymbol, bool]()
            memoHits = 0
            memoWalks = 0
            memoPruned = 0
            memoEntered = 0
        }
        memoDepth++
    }

    internal func EndMemo() {
        if memoDepth > 0 {
            memoDepth--
            if memoDepth == 0 {
                memoSaved = nil
                memoAny = nil
                memoProtocol = nil
                walkVisited = nil
                CompilationMeasurements.Count("nativeprotocol.memo-hits", memoHits)
                CompilationMeasurements.Count("nativeprotocol.memo-walks", memoWalks)
                CompilationMeasurements.Count("nativeprotocol.memo-pruned", memoPruned)
                CompilationMeasurements.Count("nativeprotocol.walk-entered", memoEntered)
                memoHits = 0
                memoWalks = 0
                memoPruned = 0
                memoEntered = 0
            }
        }
    }

    // NativeProtocolMetadata.IsProtocol reads custom-attribute data for an imported
    // interface on every call. Short-circuit non-interface types without entering
    // ReferenceNullability/ClassifyArgument and cache imported interfaces in a
    // symbol-rooted ConditionalWeakTable (issues #5144, #5201).
    internal func IsProtocol(type TypeSymbol) bool {
        var current = type
        while true {
            if current is MetadataModifiedTypeSymbol modified {
                current = modified.Unmodified
                continue
            }
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            break
        }
        if current.IsStatedNullable || current.TryGetPlatformUnderlying(out _) || current is ByRefTypeSymbol {
            return false
        }
        if current is InterfaceSymbol source {
            return source.IsProtocol
        }
        if current is MetadataTypeSymbol metaType {
            if !metaType.IsInterface || !metaType.GenericParameters.IsEmpty {
                return false
            }
        } else if current is ImportedTypeSymbol {
            if !MetadataTypeSymbolQueries.IsImportedInterface(current) {
                return false
            }
        } else {
            return false
        }
        let memo = memoProtocol
        if memo != nil {
            if memo.TryGetValue(current, out var known) {
                return known
            }
            let found = ReadImportedProtocolCached(current)
            memo[current] = found
            return found
        }
        return ReadImportedProtocolCached(current)
    }

    private func ReadImportedProtocolCached(type TypeSymbol) bool {
        if importedProtocolCache.TryGetValue(type, out var cached) {
            return cached.Value
        }
        let found = NativeProtocolMetadata.IsProtocol(type)
        importedProtocolCache.TryAdd(type, StrongBox[bool](found))
        return found
    }

    internal func ContainsSavedProtocol(type TypeSymbol) bool {
        let memo = memoSaved
        if memo != nil {
            return QueryMemoized(type, true, memo)
        }
        if activeBodyMemo is {} bodyMemo {
            return QueryBodyMemoized(type, true, bodyMemo.Saved)
        }
        if IsDefinitelyProtocolFreeLeaf(type) {
            return false
        }
        return ContainsDependency(type, true, HashSet[TypeSymbol](), HashSet[object]())
    }

    internal func ContainsProtocol(type TypeSymbol) bool {
        let memo = memoAny
        if memo != nil {
            return QueryMemoized(type, false, memo)
        }
        if activeBodyMemo is {} bodyMemo {
            return QueryBodyMemoized(type, false, bodyMemo.Any)
        }
        if IsDefinitelyProtocolFreeLeaf(type) {
            return false
        }
        return ContainsDependency(type, false, HashSet[TypeSymbol](), HashSet[object]())
    }

    private func IsDefinitelyProtocolFreeLeaf(type TypeSymbol) bool {
        var current = type
        while true {
            if current.IsBuiltInSingleton ||
                current is EnumSymbol ||
                current is TypeParameterSymbol ||
                current is MissingTypeSymbol {
                return true
            }
            if current is MetadataModifiedTypeSymbol modified {
                current = modified.Unmodified
                continue
            }
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                current = nullableUnderlying
                continue
            }
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
                continue
            }
            if current is ByRefTypeSymbol byRef {
                current = byRef.PointeeType
                continue
            }
            return false
        }
    }

    private func QueryBodyMemoized(
        type TypeSymbol,
        includeStorage bool,
        memo ConcurrentDictionary[TypeSymbol, bool]
    ) bool {
        if IsDefinitelyProtocolFreeLeaf(type) {
            return false
        }
        if memo.TryGetValue(type, out var known) {
            bodyMemoHits++
            return known
        }
        bodyMemoWalks++
        let outerVisited = bodyWalkVisited
        let outerVolatile = bodyWalkTouchedVolatile
        let visited = List[TypeSymbol]()
        bodyWalkVisited = visited
        bodyWalkTouchedVolatile = false
        var found = false
        var touchedVolatile = false
        try {
            found = ContainsDependency(type, includeStorage, HashSet[TypeSymbol](), HashSet[object]())
            touchedVolatile = bodyWalkTouchedVolatile
        } finally {
            bodyWalkVisited = outerVisited
            bodyWalkTouchedVolatile = outerVolatile || touchedVolatile
        }
        if !touchedVolatile {
            if !found {
                for entered in visited {
                    memo[entered] = false
                }
            }
            memo[type] = found
        }
        return found
    }

    private func QueryMemoized(type TypeSymbol, includeStorage bool, memo Dictionary[TypeSymbol, bool]) bool {
        if memo.TryGetValue(type, out var known) {
            memoHits++
            return known
        }
        memoWalks++
        let outer = walkVisited
        let visited = List[TypeSymbol]()
        walkVisited = visited
        var found = false
        try {
            found = ContainsDependency(type, includeStorage, HashSet[TypeSymbol](), HashSet[object]())
        } finally {
            walkVisited = outer
        }
        memoEntered += visited.Count
        // Only a negative top-level answer is recorded for the types the walk
        // entered. A walk that finds nothing has entered every type reachable
        // from its root (a cutoff only skips a type that is already entered),
        // so each entered type's own reachable set lies inside a protocol-free
        // set and is protocol-free alone. A later walk can then stop at it
        // instead of re-walking its whole graph (a class's fields reach most of
        // the compiler's types). Stopping early cannot change an answer: if
        // Box[A] is recorded, Box's definition is protocol-free, so a later walk
        // of Box[B] can only find a protocol through B, which the
        // type-argument check examines before the definition cutoff anyway. A
        // positive walk records only its root: its inner results were reached
        // under seen/importedDelegates cutoffs and prove nothing about the types
        // entered on the way. The memo is keyed per includeStorage, as the
        // walk's edges differ between the two queries.
        if !found {
            for entered in visited {
                memo[entered] = false
            }
        }
        memo[type] = found
        return found
    }

    internal func RequiresFeatureMarker(function FunctionSymbol) bool ->
    RequiresFeatureMarker(function.Type, function.Parameters, function.ReceiverType)

    internal func RequiresFeatureMarker(
        returnType TypeSymbol,
        parameters ImmutableArray[ParameterSymbol],
        receiverType TypeSymbol? = nil
    ) bool ->
    ContainsSavedProtocol(returnType) || parameters.Any(
        (parameter ParameterSymbol) -> ContainsSavedProtocol(parameter.Type)
    ) ||
        receiverType is {} receiver &&
        ContainsSavedProtocol(receiver)

    private func ContainsDependency(
        type TypeSymbol,
        includeStorage bool,
        seen HashSet[TypeSymbol],
        importedDelegates HashSet[object]
    ) bool {
        var type = type
        while true {
            let entered = walkVisited
            if entered != nil {
                let memo = if includeStorage {
                    memoSaved
                } else {
                    memoAny
                }
                if memo != nil && memo.TryGetValue(type, out var settled) {
                    memoPruned++
                    return settled
                }
                entered.Add(type)
            } else if bodyWalkVisited is {} bodyEntered {
                let sharedMemo = if includeStorage {
                    activeBodyMemo?.Saved
                } else {
                    activeBodyMemo?.Any
                }
                if sharedMemo != nil && sharedMemo.TryGetValue(type, out var settled) {
                    return settled
                }
                bodyEntered.Add(type)
            }
            if type.IsBuiltInSingleton ||
                type is EnumSymbol ||
                type is TypeParameterSymbol ||
                type is MissingTypeSymbol {
                return false
            }
            if NativeProtocolOperations.GetProtocol(type) != nil {
                return true
            }
            if type is MetadataModifiedTypeSymbol modified {
                type = modified.Unmodified
                continue
            }
            if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                type = annotatedBase
                continue
            }
            if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                type = nullableUnderlying
                continue
            }
            if type.TryGetPlatformUnderlying(out var platformUnderlying) {
                type = platformUnderlying
                continue
            }
            if type is ByRefTypeSymbol byRef {
                type = byRef.PointeeType
                continue
            }
            if type is StructSymbol aggregate {
                // Arguments precede the finite definition cut; signatures/storage follow it.
                if !aggregate.TypeArguments.IsDefaultOrEmpty {
                    for arg in aggregate.TypeArguments {
                        if ContainsDependency(arg, includeStorage, seen, importedDelegates) {
                            return true
                        }
                    }
                }
                if !aggregate.EnclosingTypeArguments.IsDefaultOrEmpty {
                    for arg in aggregate.EnclosingTypeArguments {
                        if ContainsDependency(arg, includeStorage, seen, importedDelegates) {
                            return true
                        }
                    }
                }
                if !seen.Add(aggregate.Definition) {
                    return false
                }
                if IsVolatileAnonymousStruct(aggregate) {
                    bodyWalkTouchedVolatile = true
                }
                if !includeStorage {
                    return false
                }
                for parameter in aggregate.PrimaryConstructorParameters {
                    if ContainsDependency(parameter.Type, true, seen, importedDelegates) {
                        return true
                    }
                }
                for field in aggregate.Fields {
                    if ContainsDependency(field.Type, true, seen, importedDelegates) {
                        return true
                    }
                }
                for field in aggregate.StaticFields {
                    if ContainsDependency(field.Type, true, seen, importedDelegates) {
                        return true
                    }
                }
                for property in aggregate.Properties {
                    if property.BackingField is {} backing &&
                        ContainsDependency(backing.Type, true, seen, importedDelegates) {
                        return true
                    }
                }
                for property in aggregate.StaticProperties {
                    if property.BackingField is {} backing &&
                        ContainsDependency(backing.Type, true, seen, importedDelegates) {
                        return true
                    }
                }
                if MetadataTypeSymbolQueries.TryGetLegacyClrType(aggregate, out var importedAggregate) &&
                    NativeProtocolMetadata.HasFeatureMarker(importedAggregate) {
                    return true
                }
                // Declaration scheduling permits deep base chains. Follow this edge without a native-stack continuation.
                if aggregate.BaseType is {} parent {
                    type = parent
                    continue
                }
                return false
            }
            if type is DelegateTypeSymbol named {
                if !named.TypeArguments.IsDefaultOrEmpty {
                    for arg in named.TypeArguments {
                        if ContainsDependency(arg, includeStorage, seen, importedDelegates) {
                            return true
                        }
                    }
                }
                if !seen.Add(named.Definition ?? named) {
                    return false
                }
                if ContainsDependency(named.ReturnType, includeStorage, seen, importedDelegates) {
                    return true
                }
                for parameter in named.Parameters {
                    if ContainsDependency(parameter.Type, includeStorage, seen, importedDelegates) {
                        return true
                    }
                }
                return false
            }
            if !seen.Add(type) {
                return false
            }
            if type is InterfaceSymbol contract {
                if includeStorage {
                    for field in contract.StaticFields {
                        if ContainsDependency(field.Type, true, seen, importedDelegates) {
                            return true
                        }
                    }
                }
                if !contract.TypeArguments.IsDefaultOrEmpty {
                    for arg in contract.TypeArguments {
                        if ContainsDependency(arg, includeStorage, seen, importedDelegates) {
                            return true
                        }
                    }
                }
                if !contract.EnclosingTypeArguments.IsDefaultOrEmpty {
                    for arg in contract.EnclosingTypeArguments {
                        if ContainsDependency(arg, includeStorage, seen, importedDelegates) {
                            return true
                        }
                    }
                }
                return false
            }
            switch type {
                case slice is SliceTypeSymbol {
                    type = slice.ElementType
                    continue
                }
                case array is ArrayTypeSymbol {
                    type = array.ElementType
                    continue
                }
                case rectangular is RectangularArrayTypeSymbol {
                    type = rectangular.ElementType
                    continue
                }
                case metadataArray is MetadataArrayTypeSymbol {
                    type = metadataArray.ElementType
                    continue
                }
                case pointer is PointerTypeSymbol {
                    type = pointer.PointeeType
                    continue
                }
                case seq is SequenceTypeSymbol {
                    type = seq.ElementType
                    continue
                }
                case asyncSeq is AsyncSequenceTypeSymbol {
                    type = asyncSeq.ElementType
                    continue
                }
                case channel is ChannelTypeSymbol {
                    type = channel.ElementType
                    continue
                }
                case mapSym is MapTypeSymbol {
                    if ContainsDependency(mapSym.KeyType, includeStorage, seen, importedDelegates) {
                        return true
                    }
                    type = mapSym.ValueType
                    continue
                }
                case tuple is TupleTypeSymbol {
                    for elem in tuple.ElementTypes {
                        if ContainsDependency(elem, includeStorage, seen, importedDelegates) {
                            return true
                        }
                    }
                    return false
                }
                case fn is FunctionTypeSymbol {
                    for param in fn.ParameterTypes {
                        if ContainsDependency(param, includeStorage, seen, importedDelegates) {
                            return true
                        }
                    }
                    if !object.ReferenceEquals(fn.ReturnType, TypeSymbol.Void) {
                        type = fn.ReturnType
                        continue
                    }
                    return false
                }
                case fp is FunctionPointerTypeSymbol {
                    for param in fp.ParameterTypes {
                        if ContainsDependency(param, includeStorage, seen, importedDelegates) {
                            return true
                        }
                    }
                    type = fp.ReturnType
                    continue
                }
                case mdFp is MetadataFunctionPointerTypeSymbol {
                    for param in mdFp.ParameterTypes {
                        if ContainsDependency(param, includeStorage, seen, importedDelegates) {
                            return true
                        }
                    }
                    type = mdFp.ReturnType
                    continue
                }
                case constructedMd is ConstructedMetadataTypeSymbol {
                    for arg in constructedMd.TypeArguments {
                        if ContainsDependency(arg, includeStorage, seen, importedDelegates) {
                            return true
                        }
                    }
                }
                case imp is ImportedTypeSymbol {
                    if !imp.TypeArguments.IsDefaultOrEmpty {
                        for arg in imp.TypeArguments {
                            if ContainsDependency(arg, includeStorage, seen, importedDelegates) {
                                return true
                            }
                        }
                    } else if MetadataTypeSymbolQueries.TryGetLegacyClrType(imp, out var impClr) &&
                        (impClr.IsArray || impClr.IsPointer || impClr.IsByRef || impClr.IsGenericType) {
                        for position in imp.GetElementPositions() {
                            if ContainsDependency(position, includeStorage, seen, importedDelegates) {
                                return true
                            }
                        }
                    }
                }
                case MetadataTypeSymbol { }
                default {
                    for position in type.GetElementPositions() {
                        if ContainsDependency(position, includeStorage, seen, importedDelegates) {
                            return true
                        }
                    }
                }
            }
            if StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(type, out var delegateDef, out _, out _) &&
                delegateDef.Kinds.IsDelegate &&
                importedDelegates.Add(delegateDef) && MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(
                type,
                out var metaSignature
            ) &&
                metaSignature is {} targetMetaSignature {
                if ContainsDependency(targetMetaSignature, includeStorage, seen, importedDelegates) {
                    return true
                }
            } else if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var imported) &&
                ClrTypeUtilities.IsDelegateType(imported) && importedDelegates.Add(
                if imported.IsGenericType {
                    imported.GetGenericTypeDefinition()
                } else {
                    imported
                }
            ) &&
                MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(type, out var signature) &&
                signature is {} targetSignature {
                if ContainsDependency(targetSignature, includeStorage, seen, importedDelegates) {
                    return true
                }
            }
            return includeStorage && BindingAuxHandleQueries.HasNativeProtocolFeatureMarker(type)
        }
    }

    private func TypeArguments(type TypeSymbol) ImmutableArray[TypeSymbol] -> switch type {
        case aggregate is StructSymbol: aggregate.TypeArguments.AddRange(aggregate.EnclosingTypeArguments)
        case contract is InterfaceSymbol: contract.TypeArguments
        case named is DelegateTypeSymbol: named.TypeArguments
        default: type.ConstructedTypeArguments
    }

    internal func ValidateSignature(function FunctionSymbol, diagnostics DiagnosticBag) {
        let location = function.Declaration?.Location ?? switch function.AssociatedSymbol {
            case property is PropertySymbol: property.Declaration?.Location ?? default(TextLocation)
            case eventSymbol is EventSymbol: eventSymbol.Declaration?.Location ?? default(TextLocation)
            default: default(TextLocation)
        }
        let receiver = function.ReceiverType
        let owner = function.StaticOwnerType
        if function.Accessibility == Accessibility.Public &&
            (receiver == nil || NativeProtocolMetadata.IsPublic(receiver)) &&
            (owner == nil || NativeProtocolMetadata.IsPublic(owner)) {
            ValidatePublicContractType(function.Type, location, diagnostics)
            for parameter in function.Parameters {
                ValidatePublicContractType(parameter.Type, location, diagnostics)
            }
        }
        if function.Parameters.Any(
            (parameter ParameterSymbol) ->
            parameter.RefKind != RefKind.None && ContainsProtocol(parameter.Type)
        ) ||
            function.ReturnRefKind != RefKind.None &&
            ContainsProtocol(function.Type) {
            diagnostics.ReportNativeProtocol(
                location,
                "by-reference native protocol signatures require an admitted boundary contract"
            )
        }
        if (function.IsAsyncOrSuspending || function.IsGeneric) &&
            (
                ContainsProtocol(function.Type) || function.Parameters.Any(
                    (parameter ParameterSymbol) -> ContainsProtocol(parameter.Type)
                )
            ) {
            diagnostics.ReportNativeProtocol(
                location,
                "generic or suspending native protocol signatures are not supported in this synchronous core"
            )
        }
        ValidateStorageType(function.Type, location, diagnostics)
        for parameter in function.Parameters {
            ValidateStorageType(parameter.Type, location, diagnostics)
        }
    }

    internal func ValidatePublicContractType(
        type TypeSymbol,
        location TextLocation,
        diagnostics DiagnosticBag,
        visited HashSet[TypeSymbol]? = nil
    ) {
        let seen = visited ?? HashSet[TypeSymbol]()
        if type is DelegateTypeSymbol delegateType {
            for argument in delegateType.TypeArguments {
                ValidatePublicContractType(argument, location, diagnostics, seen)
            }
        }
        if !seen.Add(
            if type is DelegateTypeSymbol namedType {
                namedType.Definition ?? namedType
            } else {
                type
            }
        ) {
            return
        }
        if NativeProtocolOperations.GetProtocol(type) is {} protocol && !NativeProtocolMetadata.IsPublic(protocol) {
            diagnostics.ReportNativeProtocol(location, "public native signatures require accessible contract types")
        }
        if type is DelegateTypeSymbol named {
            ValidatePublicContractType(named.ReturnType, location, diagnostics, seen)
            for parameter in named.Parameters {
                ValidatePublicContractType(parameter.Type, location, diagnostics, seen)
            }
        }
        for position in type.GetElementPositions() {
            ValidatePublicContractType(position, location, diagnostics, seen)
        }
    }

    internal func ValidateStorageType(
        type TypeSymbol,
        location TextLocation,
        diagnostics DiagnosticBag,
        visited HashSet[TypeSymbol]? = nil
    ) {
        // The overwhelmingly common answer is "no protocol anywhere in this type";
        // settle it before allocating the visited set (issue #5201). Either test
        // failing returns, so the order does not change the result.
        if visited == nil && !ContainsSavedProtocol(type) {
            return
        }
        // A fresh set always accepts the first type, and the query above already
        // answered for it; only a caller-supplied set needs the second query.
        let seen = visited ?? HashSet[TypeSymbol]()
        if !seen.Add(type) || visited != nil && !ContainsSavedProtocol(type) {
            return
        }
        if type.ReferenceNullability == ReferenceNullabilityKind.Platform && NativeProtocolOperations.GetProtocol(
            type
        ) != nil {
            diagnostics.ReportNativeProtocol(
                location,
                "native protocol boundaries require explicit P/P? presence, not an oblivious platform contract"
            )
        }
        if NativeProtocolOperations.GetProtocol(type) is {} protocolType &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(protocolType, out var imported) &&
            !NativeProtocolMetadata
                .Read(imported.Assembly)
                .Protocols
                .Any((candidate System.Type) -> ClrTypeUtilities.AreSame(candidate, imported)) {
            diagnostics.ReportNativeProtocol(
                location,
                "missing or invalid imported native protocol declaration evidence"
            )
        }
        let shape = StorageShape(type)
        let tuple = shape is TupleTypeSymbol || MemberLookupHandleQueries.IsCoreLibValueTuple(shape)
        if (
            shape is FunctionTypeSymbol || shape is DelegateTypeSymbol || ConversionMetadataHelpers.IsDelegateType(
                shape
            ) ||
                shape is MapTypeSymbol ||
                shape is ChannelTypeSymbol ||
                shape is SequenceTypeSymbol ||
                shape is AsyncSequenceTypeSymbol ||
                !tuple &&
                !TypeArguments(shape).IsDefaultOrEmpty
        ) {
            diagnostics.ReportNativeProtocol(
                location,
                "native protocol delegate/generic container contracts are not admitted by this core"
            )
            return
        }
        for position in type.GetElementPositions() {
            ValidateStorageType(position, location, diagnostics, seen)
        }
    }

    private func StorageShape(type TypeSymbol) TypeSymbol -> type.UnwrapAnyNullabilityAndAnnotation()

    internal func ValidateStorageErasure(
        source TypeSymbol,
        target TypeSymbol,
        location TextLocation,
        diagnostics DiagnosticBag
    ) {
        if ContainsSavedProtocol(source) && !ContainsSavedProtocol(target) {
            diagnostics.ReportNativeProtocol(
                location,
                "native protocol values cannot escape through object, nominal or generic conversions"
            )
        }
    }

    internal func ValidateProtocolSlotType(type TypeSymbol, location TextLocation, diagnostics DiagnosticBag) {
        if StorageShape(type) is ArrayTypeSymbol {
            diagnostics.ReportNativeProtocol(
                location,
                "fixed-array native protocol slots require a separately admitted reference contract"
            )
        }
        for position in type.GetElementPositions() {
            ValidateProtocolSlotType(position, location, diagnostics)
        }
    }

    internal func ValidateThrow(value BoundExpression, location TextLocation, diagnostics DiagnosticBag) {
        if ContainsSavedProtocol(value.Type) {
            diagnostics.ReportNativeProtocol(
                location,
                "native-bearing throw transport requires a separately admitted exception contract"
            )
        }
    }

    internal func ValidateExpression(node BoundExpression, diagnostics DiagnosticBag, anchor SyntaxNode?) {
        let location = (anchor ?? node.Syntax)?.Location ?? default(TextLocation)
        ValidateStorageType(node.Type, location, diagnostics)
        switch node {
            case throwing is BoundThrowExpression {
                ValidateThrow(throwing.Expression, location, diagnostics)
            }
            case conversion is BoundClrConversionCallExpression when conversion.Method is {} method {
                ValidateForeignCall(
                    method,
                    ContainsSavedProtocol(conversion.Source.Type) || ContainsSavedProtocol(conversion.Type),
                    location,
                    diagnostics
                )
            }
            case unary is BoundClrUnaryOperatorExpression {
                ValidateForeignCall(
                    unary.Method,
                    ContainsSavedProtocol(unary.Operand.Type) || ContainsSavedProtocol(unary.Type),
                    location,
                    diagnostics
                )
            }
            case literal is BoundFunctionLiteralExpression when literal.CapturedVariables.Any(
                (variable VariableSymbol) -> ContainsSavedProtocol(variable.Type)
            ) {
                diagnostics.ReportNativeProtocol(
                    location,
                    "native-bearing function capture requires a separately admitted delegate contract"
                )
            }
            case interpolation is BoundInterpolatedStringExpression when interpolation.Parts.Any(
                (part BoundInterpolatedStringPart) -> part.Value != nil && ContainsSavedProtocol(part.Value.Type)
            ) {
                diagnostics.ReportNativeProtocol(
                    location,
                    "native protocol formatting requires an explicit admitted slot; object/generic formatting escapes are blocked"
                )
            }
            case binary is BoundBinaryExpression when
            (binary.Op.SyntaxKind is SyntaxKind.EqualsEqualsToken or SyntaxKind.BangEqualsToken) &&
                (ContainsSavedProtocol(binary.Left.Type) || ContainsSavedProtocol(binary.Right.Type)) &&
                !IsNil(binary.Left) &&
                !IsNil(binary.Right) {
                diagnostics.ReportNativeProtocol(
                    location,
                    "native protocol equality/hash is not admitted; only outer presence checks are supported"
                )
            }
            case binary is BoundClrBinaryOperatorExpression {
                let hasNative = ContainsSavedProtocol(binary.Left.Type) ||
                    ContainsSavedProtocol(binary.Right.Type) ||
                    ContainsSavedProtocol(binary.Type)
                if (binary.OperatorKind is SyntaxKind.EqualsEqualsToken or SyntaxKind.BangEqualsToken) &&
                    hasNative &&
                    !IsNil(binary.Left) &&
                    !IsNil(binary.Right) {
                    diagnostics.ReportNativeProtocol(
                        location,
                        "native protocol equality/hash is not admitted; only outer presence checks are supported"
                    )
                }
                if binary.Method is {} method {
                    ValidateForeignCall(method, hasNative, location, diagnostics)
                }
            }
            case conversion is BoundConversionExpression {
                ValidateStorageErasure(conversion.Expression.Type, conversion.Type, location, diagnostics)
            }
            case safeCast is BoundAsExpression {
                ValidateStorageErasure(safeCast.Expression.Type, safeCast.Type, location, diagnostics)
            }
            case call is BoundImportedInstanceCallExpression {
                if ContainsSavedProtocol(call.Receiver.Type) && IsEqualityMember(call.Method.Name) {
                    diagnostics.ReportNativeProtocol(location, "native-bearing aggregate equality/hash is not admitted")
                }
                if NativeProtocolOperations.GetProtocol(call.Receiver.Type) is {} protocol {
                    if !ConversionMetadataHelpers.SymbolMatchesReflectionType(protocol, call.Method.DeclaringType) {
                        diagnostics.ReportNativeProtocol(
                            location,
                            "only declared native protocol slots may be called; object/equality/hash escapes are unsupported"
                        )
                    }
                } else {
                    ValidateForeignCall(
                        call.Method,
                        ContainsSavedProtocol(call.Receiver.Type) ||
                            ContainsSavedProtocol(call.Type) ||
                            call.Arguments.Any((argument BoundExpression) -> ContainsSavedProtocol(argument.Type)),
                        location,
                        diagnostics
                    )
                }
                if call.Method.IsGenericMethod &&
                    !call.TypeArgumentSymbols.IsDefaultOrEmpty &&
                    call.TypeArgumentSymbols.Any(
                        (argument TypeSymbol?) -> argument != nil && ContainsSavedProtocol(argument)
                    ) {
                    diagnostics.ReportNativeProtocol(
                        location,
                        "native protocol generic invocation contracts are not admitted"
                    )
                }
            }
            case group is BoundMethodGroupExpression when group.Receiver != nil && NativeProtocolOperations.GetProtocol(
                group.Receiver.Type
            ) != nil {
                diagnostics.ReportNativeProtocol(
                    location,
                    "native protocol method-group export requires a separately admitted delegate contract"
                )
            }
            case group is BoundClrMethodGroupExpression when group.Receiver != nil &&
                NativeProtocolOperations.GetProtocol(group.Receiver.Type) != nil {
                diagnostics.ReportNativeProtocol(
                    location,
                    "native protocol method-group export requires a separately admitted delegate contract"
                )
            }
            case call is BoundImportedCallExpression {
                if IsEqualityMember(call.Function.Method.Name) && call.Arguments.Any(
                    (argument BoundExpression) -> ContainsSavedProtocol(argument.Type)
                ) {
                    diagnostics.ReportNativeProtocol(location, "native-bearing aggregate equality/hash is not admitted")
                }
                ValidateForeignCall(
                    call.Function.Method,
                    ContainsSavedProtocol(call.Type) || call.Arguments.Any(
                        (argument BoundExpression) -> ContainsSavedProtocol(argument.Type)
                    ) ||
                        !call.TypeArgumentSymbols.IsDefaultOrEmpty &&
                        call.TypeArgumentSymbols.Any(
                            (argument TypeSymbol?) -> argument != nil && ContainsSavedProtocol(argument)
                        ),
                    location,
                    diagnostics
                )
            }
            case call is BoundClrConstructorCallExpression {
                ValidateForeignCall(
                    call.Constructor,
                    ContainsSavedProtocol(call.Type) || call.Arguments.Any(
                        (argument BoundExpression) -> ContainsSavedProtocol(argument.Type)
                    ),
                    location,
                    diagnostics
                )
            }
            case access is BoundClrPropertyAccessExpression when access.Member is PropertyInfo property &&
                property.GetMethod is {} getter {
                ValidateForeignCall(
                    getter,
                    ContainsSavedProtocol(access.Type) ||
                        access.Receiver != nil &&
                        ContainsSavedProtocol(access.Receiver.Type),
                    location,
                    diagnostics
                )
            }
            case assignment is BoundClrPropertyAssignmentExpression when assignment.Member is PropertyInfo property &&
                property.SetMethod is {} setter {
                ValidateForeignCall(
                    setter,
                    ContainsSavedProtocol(assignment.Type) ||
                        ContainsSavedProtocol(assignment.Value.Type) ||
                        assignment.Receiver != nil &&
                        ContainsSavedProtocol(assignment.Receiver.Type),
                    location,
                    diagnostics
                )
            }
            case access is BoundClrPropertyAccessExpression when access.Member is FieldInfo field {
                ValidateForeignStorage(
                    field,
                    ContainsSavedProtocol(access.Type) ||
                        access.Receiver != nil &&
                        ContainsSavedProtocol(access.Receiver.Type),
                    location,
                    diagnostics
                )
            }
            case assignment is BoundClrPropertyAssignmentExpression when assignment.Member is FieldInfo field {
                ValidateForeignStorage(
                    field,
                    ContainsSavedProtocol(assignment.Type) ||
                        ContainsSavedProtocol(assignment.Value.Type) ||
                        assignment.Receiver != nil &&
                        ContainsSavedProtocol(assignment.Receiver.Type),
                    location,
                    diagnostics
                )
            }
            case access is BoundClrIndexExpression when access.Indexer.GetMethod is {} getter {
                ValidateForeignCall(
                    getter,
                    ContainsSavedProtocol(access.Type) ||
                        ContainsSavedProtocol(access.Target.Type) ||
                        access.Arguments.Any((argument BoundExpression) -> ContainsSavedProtocol(argument.Type)),
                    location,
                    diagnostics
                )
            }
            case assignment is BoundClrIndexAssignmentExpression when assignment.Indexer.SetMethod is {} setter {
                ValidateForeignCall(
                    setter,
                    ContainsSavedProtocol(assignment.Type) ||
                        ContainsSavedProtocol(assignment.Value.Type) ||
                        assignment.Target != nil &&
                        ContainsSavedProtocol(assignment.Target.Type) ||
                        assignment.TargetExpression != nil &&
                        ContainsSavedProtocol(assignment.TargetExpression.Type) ||
                        assignment.Arguments.Any((argument BoundExpression) -> ContainsSavedProtocol(argument.Type)),
                    location,
                    diagnostics
                )
            }
            case call is BoundCallExpression when IsEqualityMember(call.Function.Name) && call.Arguments.Any(
                (argument BoundExpression) -> ContainsSavedProtocol(argument.Type)
            ) {
                diagnostics.ReportNativeProtocol(location, "native-bearing aggregate equality/hash is not admitted")
            }
            case call is BoundUserInstanceCallExpression when IsEqualityMember(call.Method.Name) &&
                ContainsSavedProtocol(call.Receiver.Type) {
                diagnostics.ReportNativeProtocol(location, "native-bearing aggregate equality/hash is not admitted")
            }
            case call is BoundCallExpression when call.Function.IsGeneric &&
                (
                    call.Arguments.Any((argument BoundExpression) -> ContainsSavedProtocol(argument.Type)) ||
                        !call.MethodTypeArguments.IsDefaultOrEmpty &&
                        call.MethodTypeArguments.Any((argument TypeSymbol) -> ContainsSavedProtocol(argument))
                ) {
                diagnostics.ReportNativeProtocol(
                    location,
                    "native protocol generic invocation contracts are not admitted"
                )
            }
            case call is BoundUserInstanceCallExpression when call.Method.IsGeneric &&
                (
                    call.Arguments.Any((argument BoundExpression) -> ContainsSavedProtocol(argument.Type)) ||
                        !call.MethodTypeArguments.IsDefaultOrEmpty &&
                        call.MethodTypeArguments.Any((argument TypeSymbol) -> ContainsSavedProtocol(argument))
                ) {
                diagnostics.ReportNativeProtocol(
                    location,
                    "native protocol generic invocation contracts are not admitted"
                )
            }
        }
    }

    internal func ValidateForeignCall(
        method MethodBase,
        hasNativeArguments bool,
        location TextLocation,
        diagnostics DiagnosticBag
    ) {
        if hasNativeArguments &&
            (method is ConstructorInfo || method.IsGenericMethod || !HasValidatedForeignContract(method)) {
            diagnostics.ReportNativeProtocol(
                location,
                "native arguments require a nongeneric metadata-aware G# contract; general foreign export is blocked"
            )
        }
    }

    private func ValidateForeignStorage(
        field FieldInfo,
        hasNativeStorage bool,
        location TextLocation,
        diagnostics DiagnosticBag
    ) {
        if hasNativeStorage && (field.DeclaringType is not{} owner || !HasValidatedForeignContract(owner)) {
            diagnostics.ReportNativeProtocol(
                location,
                "native field access requires a metadata-aware G# storage contract; general foreign export is blocked"
            )
        }
    }

    private func HasValidatedForeignContract(member MemberInfo) bool ->
    NativeProtocolMetadata.HasSupportedFeatureMarker(member) &&
        NativeProtocolMetadata.Read(member.Module.Assembly).Manifest.ValueKind !=
    System.Text.Json.JsonValueKind.Undefined

    private func IsEqualityMember(name string) bool ->
    name is "Equals" or "GetHashCode" or "op_Equality" or "op_Inequality"

    private func IsNil(value BoundExpression) bool -> switch value {
        case conversion is BoundConversionExpression: IsNil(conversion.Expression)
        case literal is BoundLiteralExpression: literal.Value == nil
        case defaultValue is BoundDefaultExpression:
        defaultValue.Type.IsStatedNullable && NativeProtocolOperations.GetProtocol(defaultValue.Type) != nil
        default: value.Type == TypeSymbol.Null
    }
}
