// <copyright file="ReferenceImageSet.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection.Metadata
import System.Runtime.InteropServices
import System.Text
import System.Threading

/// One assembly image that a (cref:ReferenceImageSet) is built from.
internal class ReferenceImage {
    internal init(bytes[]uint8, path string?, isSearched bool) {
        Bytes = bytes
        Path = path
        IsSearched = isSearched
    }

    /// Gets the image bytes.
    internal prop Bytes[]uint8

    /// Gets the path that the image was read from, or `null`.
    internal prop Path string?

    /// Gets whether the name index of the set covers the image.
    internal prop IsSearched bool
}

/// The immutable set of reference images that handle-backed symbols read (ADR-0209 section 5).
/// @remarks The set owns one (cref:MetadataModule) for each image, in reference order.
/// It resolves type references through forwards, interns the missing types and holds the name index and the well-known types.
/// The modules that the name index covers come first, in reference order. A later module is a dependency.
/// A type reference can reach a dependency, but a name lookup does not search it.
/// This is the partition that the `MetadataLoadContext` has today between the loaded assemblies and the resolver closure.
/// When two modules have the same simple name, the first one owns the name (ADR-0209 section 9).
internal class ReferenceImageSet {
    private let modulesByName Dictionary[string, MetadataModule]
    private let indexedNames Lazy[IndexedNames]
    // Constructions and arrays over consumer-independent symbols only (ADR-0209 sections 7c and 11).
    // Composites built solely from permanent set/built-in symbols stay strongly interned on the set;
    // composites mentioning process-wide wrapper symbols (`NullableTypeSymbol`, `PlatformTypeSymbol`,
    // `PointerTypeSymbol`, etc., cleared on `ReferenceResolver.Dispose()`) use `WeakTypeInternTable`
    // so repeated `Default() -> Dispose()` cycles reclaim dead wrappers instead of growing a cached set.
    private let constructions ConcurrentDictionary[(MetadataTypeSymbol, TypeArgsKey), ConstructedMetadataTypeSymbol] =
    ConcurrentDictionary[(MetadataTypeSymbol, TypeArgsKey), ConstructedMetadataTypeSymbol]()
    private let weakConstructions WeakTypeInternTable[ConstructedMetadataTypeSymbol] = WeakTypeInternTable[
        ConstructedMetadataTypeSymbol
    ]()
    // The key holds the raw header byte and the required count, so signatures that differ only there stay apart.
    private let functionPointers ConcurrentDictionary[
        (uint8, int32, TypeArgsKey),
        MetadataFunctionPointerTypeSymbol
    ] = ConcurrentDictionary[(uint8, int32, TypeArgsKey), MetadataFunctionPointerTypeSymbol]()
    private let weakFunctionPointers WeakTypeInternTable[MetadataFunctionPointerTypeSymbol] = WeakTypeInternTable[
        MetadataFunctionPointerTypeSymbol
    ]()
    // Modified types: the type beneath, the modifier types in order, and which are required.
    private let modifiedTypes ConcurrentDictionary[
        (TypeSymbol, TypeArgsKey, string),
        MetadataModifiedTypeSymbol
    ] = ConcurrentDictionary[(TypeSymbol, TypeArgsKey, string), MetadataModifiedTypeSymbol]()
    private let weakModifiedTypes WeakTypeInternTable[MetadataModifiedTypeSymbol] = WeakTypeInternTable[
        MetadataModifiedTypeSymbol
    ]()
    private let arrays ConcurrentDictionary[TypeSymbol, MetadataArrayTypeSymbol] = ConcurrentDictionary[
        TypeSymbol,
        MetadataArrayTypeSymbol
    ]()
    private let weakArrays WeakTypeInternTable[MetadataArrayTypeSymbol] = WeakTypeInternTable[MetadataArrayTypeSymbol]()
    private let nonVectorArrays ConcurrentDictionary[TypeSymbol, MetadataArrayTypeSymbol] = ConcurrentDictionary[
        TypeSymbol,
        MetadataArrayTypeSymbol
    ]()
    private let weakNonVectorArrays WeakTypeInternTable[MetadataArrayTypeSymbol] = WeakTypeInternTable[
        MetadataArrayTypeSymbol
    ]()
    private let missingTypes ConcurrentDictionary[MissingTypeKey, MissingTypeSymbol] = ConcurrentDictionary[
        MissingTypeKey,
        MissingTypeSymbol
    ]()
    // Set-owned wrapper symbol intern tables (ADR-0209 sections 5 and 7c, #5228).
    private let pointers ConcurrentDictionary[TypeSymbol, PointerTypeSymbol] = ConcurrentDictionary[
        TypeSymbol,
        PointerTypeSymbol
    ](ReferenceEqualityComparer.Instance)
    private let byRefs ConcurrentDictionary[TypeSymbol, ByRefTypeSymbol] = ConcurrentDictionary[
        TypeSymbol,
        ByRefTypeSymbol
    ](ReferenceEqualityComparer.Instance)
    private let nullables ConcurrentDictionary[TypeSymbol, NullableTypeSymbol] = ConcurrentDictionary[
        TypeSymbol,
        NullableTypeSymbol
    ](ReferenceEqualityComparer.Instance)
    private let platforms ConcurrentDictionary[TypeSymbol, PlatformTypeSymbol] = ConcurrentDictionary[
        TypeSymbol,
        PlatformTypeSymbol
    ](ReferenceEqualityComparer.Instance)
    private let slices ConcurrentDictionary[TypeSymbol, SliceTypeSymbol] = ConcurrentDictionary[
        TypeSymbol,
        SliceTypeSymbol
    ](ReferenceEqualityComparer.Instance)
    private let sequences ConcurrentDictionary[TypeSymbol, SequenceTypeSymbol] = ConcurrentDictionary[
        TypeSymbol,
        SequenceTypeSymbol
    ](ReferenceEqualityComparer.Instance)
    private let asyncSequences ConcurrentDictionary[TypeSymbol, AsyncSequenceTypeSymbol] = ConcurrentDictionary[
        TypeSymbol,
        AsyncSequenceTypeSymbol
    ](ReferenceEqualityComparer.Instance)
    private let rectangularArrays ConcurrentDictionary[(TypeSymbol, int32), RectangularArrayTypeSymbol] =
    ConcurrentDictionary[(TypeSymbol, int32), RectangularArrayTypeSymbol]()
    private let fixedArrays ConcurrentDictionary[(TypeSymbol, int32), ArrayTypeSymbol] = ConcurrentDictionary[
        (TypeSymbol, int32),
        ArrayTypeSymbol
    ]()
    private let channels ConcurrentDictionary[(TypeSymbol, ChannelDirection), ChannelTypeSymbol] = ConcurrentDictionary[
        (TypeSymbol, ChannelDirection),
        ChannelTypeSymbol
    ]()
    private let maps ConcurrentDictionary[(TypeSymbol, TypeSymbol), MapTypeSymbol] = ConcurrentDictionary[
        (TypeSymbol, TypeSymbol),
        MapTypeSymbol
    ]()
    private let tuples ConcurrentDictionary[(TypeArgsKey, NullableStringArrayKey), TupleTypeSymbol] =
    ConcurrentDictionary[(TypeArgsKey, NullableStringArrayKey), TupleTypeSymbol]()
    private let functions ConcurrentDictionary[(TypeArgsKey, string), FunctionTypeSymbol] = ConcurrentDictionary[
        (TypeArgsKey, string),
        FunctionTypeSymbol
    ]()
    private let sourceFunctionPointers ConcurrentDictionary[
        (uint8, int32, StringArrayKey, TypeArgsKey),
        FunctionPointerTypeSymbol
    ] = ConcurrentDictionary[(uint8, int32, StringArrayKey, TypeArgsKey), FunctionPointerTypeSymbol]()
    private let extensionBlockMembers ConcurrentDictionary[MetadataTypeSymbol, MetadataExtensionBlockMembers] =
    ConcurrentDictionary[MetadataTypeSymbol, MetadataExtensionBlockMembers](ReferenceEqualityComparer.Instance)
    private var extensionHolders MetadataExtensionHolderIndex?

    /// Returns cached handle-backed C# 14/15 extension-block members for [`holder`](paramref) (ADR-0209, #6335).
    internal func GetExtensionBlockMembers(holder MetadataTypeSymbol) MetadataExtensionBlockMembers ->
    extensionBlockMembers.GetOrAdd(holder, ImportedExtensionBlockMetadata.Read)

    /// Gets the lazily published whole-set extension-holder index in reference-set table order (ADR-0209 Q26).
    internal prop ExtensionHolders MetadataExtensionHolderIndex {
        get {
            let existing = Volatile.Read(&extensionHolders)
            if existing != nil {
                return existing
            }
            let created = MetadataExtensionHolderIndex.Build(this)
            return Interlocked.CompareExchange(&extensionHolders, created, nil) ?? created
        }
    }

    /// Creates a set. The searched images must come before the others.
    /// @param images The images in reference order.
    /// @exception BadImageFormatException An image is not an assembly with metadata.
    /// @exception ArgumentException A searched image follows an image that is not searched.
    internal init(images ImmutableArray[ReferenceImage]) {
        let modules = ImmutableArray.CreateBuilder[MetadataModule](images.Length)
        var searched = 0
        var sawDependency = false
        for var i = 0; i < images.Length; i++ {
            let image = images[i]
            if image.IsSearched {
                if sawDependency {
                    throw ArgumentException("A searched image follows a dependency image.", nameof(images))
                }
                searched++
            } else {
                sawDependency = true
            }
            modules.Add(MetadataModule(this, i, image.Bytes, image.Path, image.IsSearched))
        }
        Modules = modules.MoveToImmutable()
        SearchedCount = searched
        modulesByName = Dictionary[string, MetadataModule](Modules.Length, StringComparer.OrdinalIgnoreCase)
        for module in Modules {
            modulesByName.TryAdd(module.Identity.Name, module)
        }
        indexedNames = Lazy[IndexedNames](BuildIndexedNames, LazyThreadSafetyMode.ExecutionAndPublication)
        WellKnown = WellKnownTypes(this)
    }

    /// Gets the modules in reference order.
    internal prop Modules ImmutableArray[MetadataModule]

    /// Gets the number of leading modules that the name index covers.
    internal prop SearchedCount int32

    /// Gets the well-known types of the set.
    internal prop WellKnown WellKnownTypes

    /// Finds the module that owns an assembly simple name. The first module with the name owns it.
    /// @returns The module, or `null` when the set has no assembly with the name.
    internal func FindModule(simpleName string) MetadataModule? {
        return if modulesByName.TryGetValue(simpleName, out var module) {
            module
        } else {
            nil
        }
    }

    /// Gets the names that the name index holds for a searched module, in the order that reflection reports them.
    /// These are the defined names, then each name that the module forwards to a type that loads,
    /// each followed by the public nested types of the type that it resolves to.
    internal func GetIndexedNames(moduleIndex int32) List[string] -> indexedNames.Value.NamesByModule[moduleIndex]

    /// Finds the type definition that a full name denotes in the name index.
    /// The first searched module that defines or forwards the name owns it.
    /// @param fullName The full name in the spelling of reflection.
    /// @returns The definition after forwards, or `null` when no searched module has the name.
    internal func TryResolveName(fullName string) ResolvedTypeReference? {
        let snapshot = indexedNames.Value
        if !snapshot.Index.TryGetValue(fullName, out var moduleIndex) {
            return nil
        }
        let module = Modules[moduleIndex]
        if module.TryGetDefinition(fullName, out var handle) {
            return ResolvedTypeReference(module, handle)
        }
        return if snapshot.Forwarded[moduleIndex].TryGetValue(fullName, out var resolved) {
            resolved
        } else {
            nil
        }
    }

    /// Finds the type definition that a well-known name denotes.
    /// With `requireCoreLibrary`, the definition must live in a core library, the same rule as (cref:IsWellKnown):
    /// a namesake in another assembly never becomes the entry, even when it comes first. The names that the runtime
    /// binds specially need it (the tagged types and `System.TypedReference`). Other framework types, such as
    /// `System.Collections.Generic.List`1`, live in several assemblies of a reference set, so the first writer owns them.
    /// Among the allowed definitions, the first public one in reference order wins, because a dependency can embed
    /// an internal copy of a framework type (#3445, #4233). With no public copy, the first allowed definition stands.
    /// No allowed definition gives `null`, and the table then holds a missing type.
    /// @remarks The grant of `InternalsVisibleTo` to the consumer is not applied here.
    /// It belongs to the compilation, not to the set (ADR-0209 section 7c).
    internal func TryResolveVisibleName(fullName string, requireCoreLibrary bool) ResolvedTypeReference? {
        var firstAllowed ResolvedTypeReference? = nil
        for var i = 0; i < SearchedCount; i++ {
            let candidate = ResolveInModule(Modules[i], fullName, HashSet[string](StringComparer.Ordinal))
            if candidate == nil {
                continue
            }
            let candidateModule = candidate.Module
            if candidateModule == nil || requireCoreLibrary && !candidateModule.IsCoreLibrary {
                continue
            }
            if candidateModule.IsExternallyVisible(candidate.Handle) {
                return candidate
            }
            firstAllowed ??= candidate
        }
        return firstAllowed
    }

    /// Finds a type that one named assembly defines, after the forwards of that assembly.
    internal func TryResolveNameInAssembly(simpleName string, fullName string) ResolvedTypeReference? {
        let module = FindModule(simpleName)
        if module == nil {
            return nil
        }
        return ResolveInModule(module, fullName, HashSet[string](StringComparer.Ordinal))
    }

    /// Gets the symbol of a resolved type definition, or `null` for a missing type.
    internal func GetTypeSymbol(resolved ResolvedTypeReference) MetadataTypeSymbol? {
        let module = resolved.Module
        return if module == nil {
            nil
        } else {
            module.GetTypeSymbol(resolved.Handle)
        }
    }

    /// Resolves the type named by a TypeDef, TypeRef or TypeSpec handle to its definition.
    /// A TypeSpec resolves to the generic type it instantiates, because only the head is read at this stage.
    /// @returns The answer, or `null` for a TypeSpec that is not a generic instantiation.
    internal func ResolveTypeEntity(module MetadataModule, entity EntityHandle) ResolvedTypeReference? {
        if entity.Kind == HandleKind.TypeDefinition {
            return ResolvedTypeReference(module, cast[TypeDefinitionHandle](entity))
        }
        if entity.Kind == HandleKind.TypeReference {
            return ResolveTypeReference(module, cast[TypeReferenceHandle](entity))
        }
        if entity.Kind != HandleKind.TypeSpecification {
            return nil
        }
        var blob = module.Reader.GetBlobReader(
            module.Reader.GetTypeSpecification(cast[TypeSpecificationHandle](entity)).Signature
        )
        var code = blob.ReadSignatureTypeCode()
        while code == SignatureTypeCode.RequiredModifier || code == SignatureTypeCode.OptionalModifier {
            let _ = blob.ReadTypeHandle()
            code = blob.ReadSignatureTypeCode()
        }
        if code == SignatureTypeCode.GenericTypeInstance {
            // The kind byte (class or value type) comes before the type handle.
            blob.ReadByte()
            let head = blob.ReadTypeHandle()
            return if head.Kind == HandleKind.TypeSpecification {
                nil
            } else {
                ResolveTypeEntity(module, head)
            }
        }
        if code == SignatureTypeCode.TypeHandle {
            let head = blob.ReadTypeHandle()
            return if head.Kind == HandleKind.TypeSpecification {
                nil
            } else {
                ResolveTypeEntity(module, head)
            }
        }
        return nil
    }

    /// Tells whether a definition is the well-known type with this tag.
    /// A name that the runtime binds specially needs a core library: a namesake in another assembly is not the special
    /// type, even when it comes first in the table. Any other name is the table entry itself.
    internal func IsWellKnown(module MetadataModule, handle TypeDefinitionHandle, special SpecialType) bool {
        let known = WellKnown.Get(special)
        if WellKnownTypes.RequiresCoreLibrary(special) {
            return module.IsCoreLibrary && string.Equals(
                module.GetFullName(handle),
                known.FullName,
                StringComparison.Ordinal
            )
        }
        return known.Module != nil && object.ReferenceEquals(known.Module, module) && known.Handle == handle
    }

    /// Tells whether an answer is the well-known type with this tag.
    internal func IsWellKnown(resolved ResolvedTypeReference, special SpecialType) bool {
        let module = resolved.Module
        return module != nil && IsWellKnown(module, resolved.Handle, special)
    }

    /// Tells whether [`type`](paramref) can be stored in the shared (cref:ReferenceImageSet) tables
    /// without pinning any compilation-owned symbol (ADR-0209 sections 5 and 7c).
    /// @remarks O(1) for every built-in and already-set-owned symbol; iterative with memoization for
    /// uninterned composites or mixed clearable-built-in wrappers so deep chains and shared DAGs stay O(n).
    internal func IsConsumerIndependent(type TypeSymbol) bool {
        if type.IsBuiltInOnlyOwnership {
            return true
        }
        if type.OwnerImageSet != nil {
            return object.ReferenceEquals(type.OwnerImageSet, this)
        }
        var stack Stack[TypeSymbol]? = nil
        var visited HashSet[TypeSymbol]? = nil
        var current TypeSymbol? = type
        while current != nil {
            let node = current
            current = nil
            if node.IsBuiltInOnlyOwnership {
                // Consumer-independent built-in or built-in-only wrapper.

            } else if node.OwnerImageSet != nil {
                if !object.ReferenceEquals(node.OwnerImageSet, this) {
                    return false
                }
            } else if node is ConstructedMetadataTypeSymbol constructed {
                if constructed.IsCompilationOwned || !object.ReferenceEquals(constructed.Definition.Module.Set, this) {
                    return false
                }
                visited ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                if visited.Add(constructed) {
                    for arg in constructed.TypeArguments {
                        stack ??= Stack[TypeSymbol]()
                        stack.Push(arg)
                    }
                }
            } else if node is MetadataArrayTypeSymbol array {
                if array.IsCompilationOwned {
                    return false
                }
                current = array.ElementType
                continue
            } else if node is MetadataModifiedTypeSymbol modified {
                if modified.IsCompilationOwned {
                    return false
                }
                visited ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                if visited.Add(modified) {
                    for modifier in modified.Modifiers {
                        stack ??= Stack[TypeSymbol]()
                        stack.Push(modifier.Type)
                    }
                    current = modified.Unmodified
                    continue
                }
            } else if node is MetadataFunctionPointerTypeSymbol fp {
                if fp.IsCompilationOwned {
                    return false
                }
                visited ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                if visited.Add(fp) {
                    for paramType in fp.ParameterTypes {
                        stack ??= Stack[TypeSymbol]()
                        stack.Push(paramType)
                    }
                    current = fp.ReturnType
                    continue
                }
            } else if node is RectangularArrayTypeSymbol rectangular {
                current = rectangular.ElementType
                continue
            } else if node is ArrayTypeSymbol fixedArray {
                current = fixedArray.ElementType
                continue
            } else if node is SliceTypeSymbol slice {
                current = slice.ElementType
                continue
            } else if node is SequenceTypeSymbol seq {
                current = seq.ElementType
                continue
            } else if node is AsyncSequenceTypeSymbol asyncSeq {
                current = asyncSeq.ElementType
                continue
            } else if node is ChannelTypeSymbol channel {
                current = channel.ElementType
                continue
            } else if node is PointerTypeSymbol pointer {
                current = pointer.PointeeType
                continue
            } else if node is ByRefTypeSymbol byRef {
                current = byRef.PointeeType
                continue
            } else if node is PinnedTypeSymbol pinned {
                current = pinned.UnderlyingType
                continue
            } else if node is MapTypeSymbol map_ {
                visited ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                if visited.Add(map_) {
                    stack ??= Stack[TypeSymbol]()
                    stack.Push(map_.ValueType)
                    current = map_.KeyType
                    continue
                }
            } else if node is TupleTypeSymbol tuple {
                visited ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                if visited.Add(tuple) {
                    for element in tuple.ElementTypes {
                        stack ??= Stack[TypeSymbol]()
                        stack.Push(element)
                    }
                }
            } else if node is FunctionTypeSymbol fn {
                if !fn.Parameters.IsDefaultOrEmpty {
                    return false
                }
                visited ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                if visited.Add(fn) {
                    for paramType in fn.ParameterTypes {
                        stack ??= Stack[TypeSymbol]()
                        stack.Push(paramType)
                    }
                    current = fn.ReturnType
                    continue
                }
            } else if node is FunctionPointerTypeSymbol srcFp {
                if !srcFp.UnmanagedConventionClrTypes.IsEmpty {
                    return false
                }
                visited ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                if visited.Add(srcFp) {
                    for paramType in srcFp.ParameterTypes {
                        stack ??= Stack[TypeSymbol]()
                        stack.Push(paramType)
                    }
                    current = srcFp.ReturnType
                    continue
                }
            } else if node.HasNullabilityAnnotation {
                return false
            } else if node.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                current = nullableUnderlying
                continue
            } else if node.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
                continue
            } else {
                return false
            }

            if stack != nil && stack.Count > 0 {
                current = stack.Pop()
            }
        }
        return true
    }

    private func EnsureSetOwned(type TypeSymbol) {
        if !IsConsumerIndependent(type) {
            throw InvalidOperationException(
                "Consumer-dependent symbols must be interned in CompilationImportContext (ADR-0209 section 7c)."
            )
        }
    }

    /// Tells whether [`type`](paramref) is built solely from permanent built-in singletons or symbols
    /// permanently owned by this (cref:ReferenceImageSet), without any clearable process-wide fallback wrapper.
    /// @remarks O(1) for every built-in and interned symbol so deep chains and shared generic DAGs never re-traverse.
    private func IsPermanentForSet(type TypeSymbol) bool {
        if type.IsBuiltInSingleton {
            return true
        }
        if type.IsPermanentForOwnerSet {
            return object.ReferenceEquals(type.OwnerImageSet, this)
        }
        if type.OwnerImageSet != nil || type.IsBuiltInOnlyOwnership {
            return false
        }
        var stack Stack[TypeSymbol]? = nil
        var visited HashSet[TypeSymbol]? = nil
        var current TypeSymbol? = type
        while current != nil {
            let node = current
            current = nil
            if node.IsBuiltInSingleton {
                // Permanent leaf.

            } else if node.IsPermanentForOwnerSet {
                if !object.ReferenceEquals(node.OwnerImageSet, this) {
                    return false
                }
            } else if node.OwnerImageSet != nil || node.IsBuiltInOnlyOwnership {
                return false
            } else if node is ConstructedMetadataTypeSymbol constructed {
                if constructed.IsCompilationOwned || !object.ReferenceEquals(constructed.Definition.Module.Set, this) {
                    return false
                }
                visited ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                if visited.Add(constructed) {
                    for arg in constructed.TypeArguments {
                        stack ??= Stack[TypeSymbol]()
                        stack.Push(arg)
                    }
                }
            } else if node is MetadataArrayTypeSymbol array {
                if array.IsCompilationOwned {
                    return false
                }
                current = array.ElementType
                continue
            } else if node is MetadataModifiedTypeSymbol modified {
                if modified.IsCompilationOwned {
                    return false
                }
                visited ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                if visited.Add(modified) {
                    for modifier in modified.Modifiers {
                        stack ??= Stack[TypeSymbol]()
                        stack.Push(modifier.Type)
                    }
                    current = modified.Unmodified
                    continue
                }
            } else if node is MetadataFunctionPointerTypeSymbol fp {
                if fp.IsCompilationOwned {
                    return false
                }
                visited ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                if visited.Add(fp) {
                    for paramType in fp.ParameterTypes {
                        stack ??= Stack[TypeSymbol]()
                        stack.Push(paramType)
                    }
                    current = fp.ReturnType
                    continue
                }
            } else {
                return false
            }

            if stack != nil && stack.Count > 0 {
                current = stack.Pop()
            }
        }
        return true
    }

    /// Gets the interned construction of a definition over consumer-independent type arguments.
    /// Two lists of the same argument objects give the same object.
    internal func GetConstructed(
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol]
    ) ConstructedMetadataTypeSymbol {
        EnsureSetOwned(definition)
        var allPermanent = IsPermanentForSet(definition)
        for arg in typeArguments {
            EnsureSetOwned(arg)
            if allPermanent && !IsPermanentForSet(arg) {
                allPermanent = false
            }
        }
        if !allPermanent {
            return weakConstructions.GetOrAdd(
                definition,
                typeArguments,
                () -> ConstructedMetadataTypeSymbol(
                    definition,
                    typeArguments,
                    ownerImageSet: this,
                    isPermanentForSet: false
                )
            )
        }
        return constructions.GetOrAdd(
            (definition, TypeArgsKey(typeArguments)),
            (key(MetadataTypeSymbol, TypeArgsKey)) -> ConstructedMetadataTypeSymbol(
                definition,
                typeArguments,
                ownerImageSet: this,
                isPermanentForSet: true
            )
        )
    }

    /// Gets the interned function pointer type of a full header, a required count, a return type and parameter types.
    internal func GetFunctionPointer(
        header SignatureHeader,
        requiredParameterCount int32,
        returnType TypeSymbol,
        parameterTypes ImmutableArray[TypeSymbol]
    ) MetadataFunctionPointerTypeSymbol {
        EnsureSetOwned(returnType)
        var allPermanent = IsPermanentForSet(returnType)
        for paramType in parameterTypes {
            EnsureSetOwned(paramType)
            if allPermanent && !IsPermanentForSet(paramType) {
                allPermanent = false
            }
        }
        if !allPermanent {
            let tag = "${header.RawValue}:$requiredParameterCount"
            return weakFunctionPointers.GetOrAddExactWithSuffix(
                returnType,
                parameterTypes,
                tag,
                () -> MetadataFunctionPointerTypeSymbol(
                    header,
                    requiredParameterCount,
                    returnType,
                    parameterTypes,
                    ownerImageSet: this,
                    isPermanentForSet: false
                )
            )
        }
        // The return type is the first part of the key, so one list of objects holds the whole signature.
        let parts = ImmutableArray.CreateBuilder[TypeSymbol](parameterTypes.Length + 1)
        parts.Add(returnType)
        parts.AddRange(parameterTypes)
        return functionPointers.GetOrAdd(
            (header.RawValue, requiredParameterCount, TypeArgsKey(parts.ToImmutable())),
            (key(uint8, int32, TypeArgsKey)) -> MetadataFunctionPointerTypeSymbol(
                header,
                requiredParameterCount,
                returnType,
                parameterTypes,
                ownerImageSet: this,
                isPermanentForSet: true
            )
        )
    }

    /// Gets the interned modified type for a type and its modifiers in blob order.
    internal func GetModified(
        unmodified TypeSymbol,
        modifiers ImmutableArray[MetadataCustomModifier]
    ) MetadataModifiedTypeSymbol {
        EnsureSetOwned(unmodified)
        var allPermanent = IsPermanentForSet(unmodified)
        let types = ImmutableArray.CreateBuilder[TypeSymbol](modifiers.Length)
        let required = System.Text.StringBuilder()
        for modifier in modifiers {
            EnsureSetOwned(modifier.Type)
            if allPermanent && !IsPermanentForSet(modifier.Type) {
                allPermanent = false
            }
            types.Add(modifier.Type)
            required.Append(
                if modifier.IsRequired {
                    'r'
                } else {
                    'o'
                }
            )
        }
        let modTypes = types.ToImmutable()
        let requiredFlags = required.ToString()
        if !allPermanent {
            return weakModifiedTypes.GetOrAddExactWithSuffix(
                unmodified,
                modTypes,
                requiredFlags,
                () -> MetadataModifiedTypeSymbol(unmodified, modifiers, ownerImageSet: this, isPermanentForSet: false)
            )
        }
        return modifiedTypes.GetOrAdd(
            (unmodified, TypeArgsKey(modTypes), requiredFlags),
            (key(TypeSymbol, TypeArgsKey, string)) -> MetadataModifiedTypeSymbol(
                unmodified,
                modifiers,
                ownerImageSet: this,
                isPermanentForSet: true
            )
        )
    }

    /// Gets the interned single-dimensional array of a consumer-independent element type.
    internal func GetArray(elementType TypeSymbol) MetadataArrayTypeSymbol {
        EnsureSetOwned(elementType)
        if !IsPermanentForSet(elementType) {
            return weakArrays.GetOrAdd(
                elementType,
                () -> MetadataArrayTypeSymbol(elementType, true, ownerImageSet: this, isPermanentForSet: false)
            )
        }
        return arrays.GetOrAdd(
            elementType,
            (key TypeSymbol) -> MetadataArrayTypeSymbol(key, true, ownerImageSet: this, isPermanentForSet: true)
        )
    }

    /// Gets the interned rank-one non-vector array of a consumer-independent element type (`ARRAY` with rank 1).
    internal func GetNonVectorArray(elementType TypeSymbol) MetadataArrayTypeSymbol {
        EnsureSetOwned(elementType)
        if !IsPermanentForSet(elementType) {
            return weakNonVectorArrays.GetOrAdd(
                elementType,
                () -> MetadataArrayTypeSymbol(elementType, false, ownerImageSet: this, isPermanentForSet: false)
            )
        }
        return nonVectorArrays.GetOrAdd(
            elementType,
            (key TypeSymbol) -> MetadataArrayTypeSymbol(key, false, ownerImageSet: this, isPermanentForSet: true)
        )
    }

    /// Gets the interned missing type for a pair of assembly identity and full name.
    internal func GetMissing(identity AssemblyIdentity?, fullName string) MissingTypeSymbol -> missingTypes.GetOrAdd(
        MissingTypeKey(identity, fullName),
        (key MissingTypeKey) -> MissingTypeSymbol(key.Identity, key.FullName, ownerImageSet: this)
    )

    internal func GetPointer(pointeeType TypeSymbol) PointerTypeSymbol -> pointers.GetOrAdd(
        pointeeType,
        (key TypeSymbol) -> PointerTypeSymbol.CreateForSet(key, this)
    )

    internal func GetByRef(pointeeType TypeSymbol) ByRefTypeSymbol -> byRefs.GetOrAdd(
        pointeeType,
        (key TypeSymbol) -> ByRefTypeSymbol.CreateForSet(key, this)
    )

    internal func GetNullable(underlyingType TypeSymbol) NullableTypeSymbol -> nullables.GetOrAdd(
        underlyingType,
        (key TypeSymbol) -> NullableTypeSymbol.CreateForSet(key, this)
    )

    internal func GetPlatform(underlyingType TypeSymbol) PlatformTypeSymbol -> platforms.GetOrAdd(
        underlyingType,
        (key TypeSymbol) -> PlatformTypeSymbol.CreateForSet(key, this)
    )

    internal func GetSlice(elementType TypeSymbol) SliceTypeSymbol -> slices.GetOrAdd(
        elementType,
        (key TypeSymbol) -> SliceTypeSymbol.CreateForSet(key, this)
    )

    internal func GetSequence(elementType TypeSymbol) SequenceTypeSymbol -> sequences.GetOrAdd(
        elementType,
        (key TypeSymbol) -> SequenceTypeSymbol.CreateForSet(key, this)
    )

    internal func GetAsyncSequence(elementType TypeSymbol) AsyncSequenceTypeSymbol -> asyncSequences.GetOrAdd(
        elementType,
        (key TypeSymbol) -> AsyncSequenceTypeSymbol.CreateForSet(key, this)
    )

    internal func GetRectangularArray(elementType TypeSymbol, rank int32) RectangularArrayTypeSymbol ->
    rectangularArrays.GetOrAdd(
        (elementType, rank),
        (key(TypeSymbol, int32)) -> RectangularArrayTypeSymbol.CreateForSet(key.Item1, key.Item2, this)
    )

    internal func GetFixedArray(elementType TypeSymbol, length int32) ArrayTypeSymbol -> fixedArrays.GetOrAdd(
        (elementType, length),
        (key(TypeSymbol, int32)) -> ArrayTypeSymbol.CreateForSet(key.Item1, key.Item2, this)
    )

    internal func GetChannel(elementType TypeSymbol, direction ChannelDirection) ChannelTypeSymbol -> channels.GetOrAdd(
        (elementType, direction),
        (key(TypeSymbol, ChannelDirection)) -> ChannelTypeSymbol.CreateForSet(key.Item1, key.Item2, this)
    )

    internal func GetMap(keyType TypeSymbol, valueType TypeSymbol) MapTypeSymbol -> maps.GetOrAdd(
        (keyType, valueType),
        (key(TypeSymbol, TypeSymbol)) -> MapTypeSymbol.CreateForSet(key.Item1, key.Item2, this)
    )

    internal func GetTuple(
        elementTypes ImmutableArray[TypeSymbol],
        elementNames ImmutableArray[string?]
    ) TupleTypeSymbol {
        let namesKey = if elementNames.IsDefaultOrEmpty {
            NullableStringArrayKey.Empty
        } else {
            NullableStringArrayKey(elementNames)
        }
        return tuples.GetOrAdd(
            (TypeArgsKey(elementTypes), namesKey),
            (_(TypeArgsKey, NullableStringArrayKey)) -> TupleTypeSymbol.CreateForSet(elementTypes, elementNames, this)
        )
    }

    internal func GetFunction(
        parameterTypes ImmutableArray[TypeSymbol],
        normalizedFlags ImmutableArray[bool],
        returnType TypeSymbol,
        hasAnyVariadic bool
    ) FunctionTypeSymbol {
        let parts = ImmutableArray.CreateBuilder[TypeSymbol](parameterTypes.Length + 1)
        parts.Add(returnType)
        parts.AddRange(parameterTypes)
        var variadicTag = string.Empty
        if hasAnyVariadic {
            let sb = StringBuilder(normalizedFlags.Length)
            for flag in normalizedFlags {
                sb.Append(
                    if flag {
                        '1'
                    } else {
                        '0'
                    }
                )
            }
            variadicTag = sb.ToString()
        }
        return functions.GetOrAdd(
            (TypeArgsKey(parts.MoveToImmutable()), variadicTag),
            (_(TypeArgsKey, string)) -> FunctionTypeSymbol.CreateForSet(
                parameterTypes,
                normalizedFlags,
                returnType,
                hasAnyVariadic,
                this
            )
        )
    }

    internal func GetSourceFunctionPointer(
        isManaged bool,
        callingConvention CallingConvention,
        isUnmanagedExtended bool,
        unmanagedConventions ImmutableArray[string],
        parameterTypes ImmutableArray[TypeSymbol],
        returnType TypeSymbol
    ) FunctionPointerTypeSymbol {
        let kindByte uint8 = if isManaged {
            uint8(0)
        } else if isUnmanagedExtended {
            uint8(2)
        } else {
            uint8(1)
        }
        let conventionsKey = if unmanagedConventions.IsDefaultOrEmpty {
            StringArrayKey.Empty
        } else {
            StringArrayKey(unmanagedConventions)
        }
        let parts = ImmutableArray.CreateBuilder[TypeSymbol](parameterTypes.Length + 1)
        parts.Add(returnType)
        parts.AddRange(parameterTypes)
        return sourceFunctionPointers.GetOrAdd(
            (kindByte, int32(callingConvention), conventionsKey, TypeArgsKey(parts.MoveToImmutable())),
            (_(uint8, int32, StringArrayKey, TypeArgsKey)) -> FunctionPointerTypeSymbol.CreateForSet(
                isManaged,
                callingConvention,
                isUnmanagedExtended,
                unmanagedConventions,
                parameterTypes,
                returnType,
                this
            )
        )
    }

    /// Resolves a type reference row of a module to the definition it names, or to a missing type.
    /// Forwards are followed to the definition. The module that forwarded the type never appears in the answer.
    internal func ResolveTypeReference(
        module MetadataModule,
        handle TypeReferenceHandle
    ) ResolvedTypeReference -> module.GetOrAddTypeReference(handle, () -> ResolveTypeReferenceCore(module, handle))

    // The answer depends on the row alone, never on the call path, so the memo cannot make it depend on lookup order.
    private func ResolveTypeReferenceCore(module MetadataModule, handle TypeReferenceHandle) ResolvedTypeReference {
        let reader = module.Reader
        let reference = reader.GetTypeReference(handle)
        let segment = MetadataTypeNameReader.SpellReferenceSegment(reader, reference)
        let resolutionScope = reference.ResolutionScope
        if resolutionScope.Kind == HandleKind.AssemblyReference {
            let target = AssemblyIdentity.FromReference(
                reader.GetAssemblyReference(cast[AssemblyReferenceHandle](resolutionScope))
            )
            return ResolveInAssembly(target, segment)
        }
        if resolutionScope.Kind == HandleKind.TypeReference {
            // A nested type: resolve the enclosing type first, then look for the nested name in the same module.
            if MetadataTypeNameReader.IsEnclosingChainTooDeep(module.Reader, handle) {
                return ResolvedTypeReference(GetMissing(module.Identity, segment))
            }
            let enclosing = ResolveTypeReference(module, cast[TypeReferenceHandle](resolutionScope))
            let nestedName = enclosing.FullName + "+" + segment
            if enclosing.Module is {} enclosingModule {
                return if enclosingModule.TryGetDefinition(nestedName, out var nested) {
                    ResolvedTypeReference(enclosingModule, nested)
                } else {
                    ResolvedTypeReference(GetMissing(enclosingModule.Identity, nestedName))
                }
            }
            return ResolvedTypeReference(GetMissing(enclosing.Missing?.AssemblyIdentity, nestedName))
        }
        if resolutionScope.Kind == HandleKind.ModuleDefinition && module.TryGetDefinition(segment, out var own) {
            return ResolvedTypeReference(module, own)
        }
        // A module reference (multi-module assembly) and a nil scope (exported type) are not importable.
        return ResolvedTypeReference(GetMissing(module.Identity, segment))
    }

    private func ResolveInAssembly(target AssemblyIdentity, fullName string) ResolvedTypeReference {
        let module = FindModule(target.Name)
        if module != nil {
            let found = ResolveInModule(module, fullName, HashSet[string](StringComparer.Ordinal))
            if found != nil {
                return found
            }
        }
        return ResolvedTypeReference(GetMissing(target, fullName))
    }

    // Finds the definition of a name in a module or, through its forwards, in another module.
    private func ResolveInModule(
        module MetadataModule,
        fullName string,
        visiting HashSet[string]
    ) ResolvedTypeReference? {
        if module.TryGetDefinition(fullName, out var handle) {
            return ResolvedTypeReference(module, handle)
        }
        // A nested name: a facade forwards the enclosing type, and the nested type goes with it.
        let separator = MetadataTypeNameReader.NestingSeparatorIndex(fullName)
        if separator > 0 {
            let outer = ResolveInModule(
                module,
                fullName.Substring(0, separator),
                HashSet[string](StringComparer.Ordinal)
            )
            let outerModule = outer?.Module
            if outer != nil && outerModule != nil && outerModule.TryGetDefinition(
                outer.FullName + fullName.Substring(separator),
                out var nested
            ) {
                return ResolvedTypeReference(outerModule, nested)
            }
        }
        // A cycle of forwards ends the search.
        if !visiting.Add(module.Identity.Name) {
            return nil
        }
        if module.GetForwardTargets(fullName) is {} targets {
            for target in targets {
                let next = FindModule(target)
                if next != nil {
                    let found = ResolveInModule(next, fullName, visiting)
                    if found != nil {
                        return found
                    }
                }
            }
        }
        return nil
    }

    private func BuildIndexedNames() IndexedNames {
        let index = Dictionary[string, int32](StringComparer.Ordinal)
        let namesByModule = List[List[string]](SearchedCount)
        let forwarded = List[Dictionary[string, ResolvedTypeReference]](SearchedCount)
        for var i = 0; i < SearchedCount; i++ {
            let module = Modules[i]
            let names = List[string](module.DefinedNames)
            let resolutions = Dictionary[string, ResolvedTypeReference](StringComparer.Ordinal)
            for forward in module.Forwarded {
                // The forwarded name counts only when the target loads and declares it, as reflection reports.
                let target = FindModule(forward.Value)
                if target == nil {
                    continue
                }
                let declaring = ResolveInModule(target, forward.Key, HashSet[string](StringComparer.Ordinal))
                if declaring?.Module is {} declaringModule {
                    AddWithPublicNestedTypes(declaringModule, forward.Key, names, resolutions)
                }
            }
            namesByModule.Add(names)
            forwarded.Add(resolutions)
        }
        // The first module in reference order owns a name.
        for var i = 0; i < namesByModule.Count; i++ {
            for name in namesByModule[i] {
                index.TryAdd(name, i)
            }
        }
        return IndexedNames(index, namesByModule, forwarded)
    }

    private func AddWithPublicNestedTypes(
        declaring MetadataModule,
        name string,
        destination List[string],
        resolutions Dictionary[string, ResolvedTypeReference]
    ) {
        destination.Add(name)
        if declaring.TryGetDefinition(name, out var handle) {
            resolutions.TryAdd(name, ResolvedTypeReference(declaring, handle))
        }
        if declaring.GetPublicNestedTypes(name) is {} children {
            for child in children {
                AddWithPublicNestedTypes(declaring, child, destination, resolutions)
            }
        }
    }
}

/// The name index of a (cref:ReferenceImageSet): each name maps to the first searched module that defines or forwards it.
internal class IndexedNames {
    internal init(
        index Dictionary[string, int32],
        namesByModule List[List[string]],
        forwarded List[Dictionary[string, ResolvedTypeReference]]
    ) {
        Index = index
        NamesByModule = namesByModule
        Forwarded = forwarded
    }

    internal prop Index Dictionary[string, int32]
    internal prop NamesByModule List[List[string]]
    internal prop Forwarded List[Dictionary[string, ResolvedTypeReference]]
}

/// The key of an interned missing type.
internal class MissingTypeKey : IEquatable[MissingTypeKey] {
    internal init(identity AssemblyIdentity?, fullName string) {
        Identity = identity
        FullName = fullName
    }

    internal prop Identity AssemblyIdentity?

    internal prop FullName string

    func Equals(other MissingTypeKey?) bool -> other != nil && string.Equals(
        FullName,
        other.FullName,
        StringComparison.Ordinal
    ) &&
        object.Equals(Identity, other.Identity)

    override func Equals(obj object?) bool -> obj is MissingTypeKey other && Equals(other)

    override func GetHashCode() int32 -> HashCode.Combine(
        StringComparer.Ordinal.GetHashCode(FullName),
        Identity?.GetHashCode() ?? 0
    )
}

/// Ordinal-equality key for nullable string arrays such as tuple element names.
internal class NullableStringArrayKey : IEquatable[NullableStringArrayKey] {
    private let values ImmutableArray[string?]

    internal init(values ImmutableArray[string?]) {
        this.values = if values.IsDefault {
            ImmutableArray[string?].Empty
        } else {
            values
        }
    }

    func Equals(other NullableStringArrayKey?) bool {
        if other == nil || values.Length != other.values.Length {
            return false
        }
        for var i = 0; i < values.Length; i++ {
            if !string.Equals(values[i], other.values[i], StringComparison.Ordinal) {
                return false
            }
        }
        return true
    }

    override func Equals(obj object?) bool -> obj is NullableStringArrayKey other && Equals(other)

    override func GetHashCode() int32 {
        var hash = 17
        for var i = 0; i < values.Length; i++ {
            let item = values[i]
            let part = if item == nil {
                0
            } else {
                StringComparer.Ordinal.GetHashCode(item)
            }
            hash = unchecked((hash * 31) + part)
        }
        return hash
    }

    shared {
        internal let Empty NullableStringArrayKey = NullableStringArrayKey(ImmutableArray[string?].Empty)
    }
}

/// Ordinal-equality key for string arrays such as extended unmanaged calling convention lists.
internal class StringArrayKey : IEquatable[StringArrayKey] {
    private let values ImmutableArray[string]

    internal init(values ImmutableArray[string]) {
        this.values = if values.IsDefault {
            ImmutableArray[string].Empty
        } else {
            values
        }
    }

    func Equals(other StringArrayKey?) bool {
        if other == nil || values.Length != other.values.Length {
            return false
        }
        for var i = 0; i < values.Length; i++ {
            if !string.Equals(values[i], other.values[i], StringComparison.Ordinal) {
                return false
            }
        }
        return true
    }

    override func Equals(obj object?) bool -> obj is StringArrayKey other && Equals(other)

    override func GetHashCode() int32 {
        var hash = 17
        for var i = 0; i < values.Length; i++ {
            hash = unchecked((hash * 31) + StringComparer.Ordinal.GetHashCode(values[i]))
        }
        return hash
    }

    shared {
        internal let Empty StringArrayKey = StringArrayKey(ImmutableArray[string].Empty)
    }
}
