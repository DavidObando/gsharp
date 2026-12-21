// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Runtime.CompilerServices
import System.Threading

/// Reads annotations attached to CLR relationship rows, which reflection omits.
internal shared class ClrSignatureMetadata {
    internal data struct ResolvedMethodImplRow(BodyToken int32, BodyModule Module, Target MethodInfo) : IEquatable[
        ResolvedMethodImplRow
    ] { }

    // Rows are immutable metadata of the declaration, so hierarchy walks read each image once.
    private var interfaceRows ConditionalWeakTable[
        Type,
        StrongBox[ImmutableArray[(Layout Type, Flags ImmutableArray[uint8], TupleNames ImmutableArray[string?])]]
    ] = ConditionalWeakTable[
        Type,
        StrongBox[ImmutableArray[(Layout Type, Flags ImmutableArray[uint8], TupleNames ImmutableArray[string?])]]
    ]()

    private var methodImplRows ConditionalWeakTable[
        Type,
        StrongBox[(Rows ImmutableArray[ResolvedMethodImplRow], HasUnresolved bool)?]
    ] = ConditionalWeakTable[Type, StrongBox[(Rows ImmutableArray[ResolvedMethodImplRow], HasUnresolved bool)?]]()

    private var declaredInterfaces ConditionalWeakTable[Type, StrongBox[ImmutableArray[Type]?]] = ConditionalWeakTable[
        Type,
        StrongBox[ImmutableArray[Type]?]
    ]()

    private var externalMlcMetadata ConditionalWeakTable[
        Assembly,
        StrongBox[ReferenceResolver.AssemblyMetadataImage?]
    ] = ConditionalWeakTable[Assembly, StrongBox[ReferenceResolver.AssemblyMetadataImage?]]()

    /// Releases rows keyed on (cref:Type) objects of a disposed load context.
    internal func ClearCache() {
        Volatile.Write(
            &interfaceRows,
            ConditionalWeakTable[
                Type,
                StrongBox[
                    ImmutableArray[(Layout Type, Flags ImmutableArray[uint8], TupleNames ImmutableArray[string?])]
                ]
            ]()
        )
        Volatile.Write(
            &methodImplRows,
            ConditionalWeakTable[Type, StrongBox[(Rows ImmutableArray[ResolvedMethodImplRow], HasUnresolved bool)?]]()
        )
        Volatile.Write(&declaredInterfaces, ConditionalWeakTable[Type, StrongBox[ImmutableArray[Type]?]]())
        Volatile.Write(
            &externalMlcMetadata,
            ConditionalWeakTable[Assembly, StrongBox[ReferenceResolver.AssemblyMetadataImage?]]()
        )
    }

    internal func Interfaces(declaration Type) ImmutableArray[
        (Layout Type, Flags ImmutableArray[uint8], TupleNames ImmutableArray[string?])
    ] {
        let rows = Volatile.Read(&interfaceRows)
        if rows.TryGetValue(declaration, out var cached) {
            return cached.Value
        }
        let read = ReadInterfaces(declaration)
        rows.AddOrUpdate(
            declaration,
            StrongBox[ImmutableArray[(Layout Type, Flags ImmutableArray[uint8], TupleNames ImmutableArray[string?])]](
                read
            )
        )
        return read
    }

    private func TryOpenSignatureMetadata(
        assembly Assembly,
        @NotNullWhen(true) out metadata ReferenceResolver.AssemblyMetadataImage?
    ) bool {
        if ReferenceResolver.TryCaptureLoadedAssemblyMetadata(assembly, out metadata) {
            return true
        }
        // External MetadataLoadContext callers (outside ReferenceResolver) have no
        // AssemblyImages entry and are not runtime assemblies, so TryGetRawMetadata
        // is unavailable; fall back to OpenAssemblyImage strictly for genuine MLC
        // assemblies so runtime assemblies and synthetic custom subclasses never touch disk.
        if ReferenceResolver.IsExternalMetadataLoadContextAssembly(assembly) {
            let cache = Volatile.Read(&externalMlcMetadata)
            if cache.TryGetValue(assembly, out var cached) {
                metadata = cached.Value
                return metadata != nil
            }
            var opened ReferenceResolver.AssemblyMetadataImage? = nil
            using let image = ReferenceResolver.OpenAssemblyImage(assembly)
            if image != nil {
                using let copy = MemoryStream()
                image.CopyTo(copy)
                opened = ReferenceResolver.AssemblyMetadataImage(copy.ToArray(), isRawMetadata: false)
            }
            cache.AddOrUpdate(assembly, StrongBox[ReferenceResolver.AssemblyMetadataImage?](opened))
            metadata = opened
            return metadata != nil
        }
        metadata = nil
        return false
    }

    /// Reads PE `MethodImpl` rows declared on [`declaringType`](paramref) in metadata table order (#5174).
    /// Returns `false` when PE metadata is unavailable (for example, dynamic emit types).
    internal func TryGetMethodImplRows(
        declaringType Type,
        out rows ImmutableArray[ResolvedMethodImplRow]
    ) bool -> TryGetMethodImplRows(declaringType, out rows, out _)

    /// Reads PE `MethodImpl` rows declared on [`declaringType`](paramref) in metadata table order (#5174),
    /// also reporting whether any row could not be resolved (for example due to a missing assembly).
    internal func TryGetMethodImplRows(
        declaringType Type,
        out rows ImmutableArray[ResolvedMethodImplRow],
        out hasUnresolved bool
    ) bool {
        rows = default(ImmutableArray[ResolvedMethodImplRow])
        hasUnresolved = false
        if declaringType.IsGenericParameter || declaringType.HasElementType || ClrTypeUtilities.IsUnfinishedEmitType(
            declaringType
        ) ||
            ClrTypeUtilities.IsTypeBuilderInstantiation(declaringType) {
            return false
        }
        let cache = Volatile.Read(&methodImplRows)
        if cache.TryGetValue(declaringType, out var cached) {
            if cached.Value is {} cachedRows {
                rows = cachedRows.Rows
                hasUnresolved = cachedRows.HasUnresolved
                return true
            }
            return false
        }
        let read = ReadMethodImplRows(declaringType)
        cache.AddOrUpdate(
            declaringType,
            StrongBox[(Rows ImmutableArray[ResolvedMethodImplRow], HasUnresolved bool)?](read)
        )
        if read is {} resolvedRows {
            rows = resolvedRows.Rows
            hasUnresolved = resolvedRows.HasUnresolved
            return true
        }
        return false
    }

    /// Checks whether [`declaringType`](paramref) directly declares an `InterfaceImpl` row for
    /// [`targetInterface`](paramref) or a sub-interface extending it using exact CLR type identity (#5174).
    /// Returns `false` when PE metadata is unavailable or interface identities cannot be verified.
    internal func TryDeclaresInterfaceOrDerived(declaringType Type, targetInterface Type, out declares bool) bool {
        declares = false
        if declaringType.IsGenericParameter || declaringType.HasElementType || ClrTypeUtilities.IsUnfinishedEmitType(
            declaringType
        ) ||
            ClrTypeUtilities.IsTypeBuilderInstantiation(declaringType) {
            return false
        }
        let cache = Volatile.Read(&declaredInterfaces)
        var resolved ImmutableArray[Type]? = nil
        if cache.TryGetValue(declaringType, out var cached) {
            resolved = cached.Value
        } else {
            resolved = ReadDeclaredInterfaces(declaringType)
            cache.AddOrUpdate(declaringType, StrongBox[ImmutableArray[Type]?](resolved))
        }
        if resolved is not{} declared {
            return false
        }
        for iface in declared {
            if AreSameClrTypeIdentity(iface, targetInterface) {
                declares = true
                return true
            }
            var inherited []Type
            try {
                inherited = iface.GetInterfaces()
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) || ex is NotSupportedException {
                return false
            }
            for baseIface in inherited {
                if AreSameClrTypeIdentity(baseIface, targetInterface) {
                    declares = true
                    return true
                }
            }
        }
        return true
    }

    /// Compares two CLR reflection types by module/assembly identity rather than `FullName` alone (#5174).
    internal func AreSameClrTypeIdentity(left Type?, right Type?) bool {
        if left == nil || right == nil {
            return left == right
        }
        if object.ReferenceEquals(left, right) {
            return true
        }
        let leftBase = left.UnderlyingSystemType
        let rightBase = right.UnderlyingSystemType
        if leftBase.IsArray || rightBase.IsArray {
            return leftBase.IsArray &&
                rightBase.IsArray &&
                leftBase.IsSZArray == rightBase.IsSZArray &&
                leftBase.GetArrayRank() == rightBase.GetArrayRank() &&
                AreSameClrTypeIdentity(leftBase.GetElementType(), rightBase.GetElementType())
        }
        if leftBase.IsByRef || rightBase.IsByRef {
            return leftBase.IsByRef &&
                rightBase.IsByRef &&
                AreSameClrTypeIdentity(leftBase.GetElementType(), rightBase.GetElementType())
        }
        if leftBase.IsPointer || rightBase.IsPointer {
            return leftBase.IsPointer &&
                rightBase.IsPointer &&
                AreSameClrTypeIdentity(leftBase.GetElementType(), rightBase.GetElementType())
        }
        if leftBase.IsFunctionPointer || rightBase.IsFunctionPointer {
            return leftBase.IsFunctionPointer &&
                rightBase.IsFunctionPointer &&
                SameSlotFunctionPointer(left, right, nil, nil)
        }
        if leftBase.IsGenericParameter || rightBase.IsGenericParameter {
            return leftBase.IsGenericParameter && rightBase.IsGenericParameter && ClrTypeUtilities.IsSameAsCore(
                leftBase,
                rightBase,
                nil,
                nil
            )
        }
        if leftBase.IsGenericType || rightBase.IsGenericType {
            if !leftBase.IsGenericType ||
                !rightBase.IsGenericType ||
                leftBase.IsGenericTypeDefinition != rightBase.IsGenericTypeDefinition {
                return false
            }
            if !leftBase.IsGenericTypeDefinition {
                if !SameNominalTypeDefinition(
                    leftBase.GetGenericTypeDefinition(),
                    rightBase.GetGenericTypeDefinition()
                ) {
                    return false
                }
                let leftArgs = leftBase.GetGenericArguments()
                let rightArgs = rightBase.GetGenericArguments()
                if leftArgs.Length != rightArgs.Length {
                    return false
                }
                for var i = 0; i < leftArgs.Length; i++ {
                    if !AreSameClrTypeIdentity(leftArgs[i], rightArgs[i]) {
                        return false
                    }
                }
                return true
            }
        }
        return SameNominalTypeDefinition(leftBase, rightBase)
    }

    private func ReadDeclaredInterfaces(declaringType Type) ImmutableArray[Type]? {
        if !TryOpenSignatureMetadata(declaringType.Assembly, out var metadata) {
            return nil
        }
        try {
            let typeToken = declaringType.MetadataToken
            if (typeToken & 0xFF000000) != 0x02000000 {
                return nil
            }
            return metadata.Read(
                (reader MetadataReader) -> {
                    let rowNumber = typeToken & 0xffffff
                    if rowNumber <= 0 || rowNumber > reader.GetTableRowCount(TableIndex.TypeDef) {
                        return default(ImmutableArray[Type]?)
                    }
                    let definition = reader.GetTypeDefinition(MetadataTokens.TypeDefinitionHandle(rowNumber))
                    let ifaceImpls = definition.GetInterfaceImplementations()
                    if ifaceImpls.Count == 0 {
                        return ImmutableArray[Type].Empty
                    }
                    let candidates = ClrTypeUtilities.SafeGetInterfaces(declaringType)
                    let matcher = SignatureMatcher(declaringType, nil)
                    let result = ImmutableArray.CreateBuilder[Type](ifaceImpls.Count)
                    for handle in ifaceImpls {
                        let row = reader.GetInterfaceImplementation(handle)
                        if TryMatch(reader, row.Interface, matcher, candidates) is {} matched {
                            result.Add(matched)
                        } else {
                            return default(ImmutableArray[Type]?)
                        }
                    }
                    return result.ToImmutable()
                }
            )
        } catch (ex Exception) when ex is BadImageFormatException ||
            ex is InvalidDataException ||
            ex is InvalidOperationException ||
            ex is NotSupportedException ||
            ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return nil
        }
    }

    /// Resolves [`method`](paramref) to the base virtual method that introduced its primary CLR slot (#5174).
    /// Walks only the reuse-slot (`!NewSlot`) virtual chain on open declarations with inheritance
    /// substitutions preserved; a `NewSlot` method always introduces its own independent primary slot
    /// regardless of any `MethodImpl` rows it carries, with zero `GetBaseDefinition` calls on
    /// `MetadataLoadContext` members.
    internal func GetBaseSlotDefinition(method MethodInfo) MethodInfo {
        var current = NormalizeToOpenDeclaringMethod(method)
        if ClrTypeUtilities.IsUnfinishedEmitType(current.DeclaringType) || ClrTypeUtilities.IsTypeBuilderInstantiation(
            current.DeclaringType
        ) {
            return current
        }
        var visited HashSet[(Module, int32)]? = nil
        var firstKey = default((Module, int32))
        var hasFirstKey = false
        while true {
            if current.IsStatic ||
                !current.IsVirtual ||
                (current.Attributes & MethodAttributes.NewSlot) != 0 ||
                current.DeclaringType is not{} declaringType ||
                declaringType.IsInterface ||
                ClrTypeUtilities.IsUnfinishedEmitType(declaringType) || ClrTypeUtilities.IsTypeBuilderInstantiation(
                declaringType
            ) {
                break
            }
            let currentToken = current.MetadataToken
            let currentModule = current.Module
            if !hasFirstKey {
                firstKey = (currentModule, currentToken)
                hasFirstKey = true
            } else {
                if visited == nil {
                    visited = HashSet[(Module, int32)](){firstKey}
                }
                if !visited.Add((currentModule, currentToken)) {
                    break
                }
            }
            let reuseBase = FindBaseReuseSlotMethod(declaringType, current)
            if reuseBase == nil {
                break
            }
            current = NormalizeToOpenDeclaringMethod(reuseBase)
        }
        return current
    }

    private func NormalizeToOpenDeclaringMethod(method MethodInfo) MethodInfo {
        let normalized = NormalizeGenericMethodDefinition(method)
        if normalized.DeclaringType is not{IsGenericType: true, IsGenericTypeDefinition: false} declaringType ||
            ClrTypeUtilities.IsUnfinishedEmitType(declaringType) || ClrTypeUtilities.IsTypeBuilderInstantiation(
            declaringType
        ) {
            return normalized
        }
        const flags = BindingFlags.Instance | BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic |
        BindingFlags.DeclaredOnly
        let openDeclaringType = declaringType.GetGenericTypeDefinition()
        return ClrTypeUtilities.FindMetadataDefinition(
            openDeclaringType,
            normalized,
            flags,
            safeEnumeration: true
        ) as MethodInfo ??
            normalized
    }

    private func NormalizeGenericMethodDefinition(method MethodInfo) MethodInfo ->
    if method.IsGenericMethod && !method.IsGenericMethodDefinition {
        method.GetGenericMethodDefinition()
    } else {
        method
    }

    private func ReadMethodImplRows(declaringType Type)(
        Rows ImmutableArray[ResolvedMethodImplRow],
        HasUnresolved bool
    )? {
        if !TryOpenSignatureMetadata(declaringType.Assembly, out var metadata) {
            return nil
        }
        try {
            let typeToken = declaringType.MetadataToken
            if (typeToken & 0xFF000000) != 0x02000000 {
                return nil
            }
            return metadata.Read(
                (reader MetadataReader) -> {
                    let rowNumber = typeToken & 0xffffff
                    if rowNumber <= 0 || rowNumber > reader.GetTableRowCount(TableIndex.TypeDef) {
                        return default((Rows ImmutableArray[ResolvedMethodImplRow], HasUnresolved bool)?)
                    }
                    let definition = reader.GetTypeDefinition(MetadataTokens.TypeDefinitionHandle(rowNumber))
                    let methodImpls = definition.GetMethodImplementations()
                    if methodImpls.Count == 0 {
                        return (ImmutableArray[ResolvedMethodImplRow].Empty, false)
                    }
                    let candidateTypes = CollectMethodImplCandidateTypes(declaringType)
                    let typeMatcher = SignatureMatcher(declaringType, nil)
                    let result = ImmutableArray.CreateBuilder[ResolvedMethodImplRow](methodImpls.Count)
                    var hasUnresolved = false
                    for handle in methodImpls {
                        let impl = reader.GetMethodImplementation(handle)
                        var bodyToken int32 = 0
                        var bodyModule Module? = nil
                        switch impl.MethodBody.Kind {
                            case HandleKind.MethodDefinition {
                                bodyToken = MetadataTokens.GetToken(impl.MethodBody)
                                bodyModule = declaringType.Module
                            }
                            case HandleKind.MemberReference {
                                if ResolveMethodImplMember(
                                    reader,
                                    impl.MethodBody,
                                    declaringType,
                                    typeMatcher,
                                    candidateTypes
                                ) is {} resolvedBody {
                                    bodyToken = resolvedBody.MetadataToken
                                    bodyModule = resolvedBody.Module
                                }
                            }
                            default { }
                        }
                        if bodyModule == nil {
                            hasUnresolved = true
                            continue
                        }
                        if ResolveMethodImplMember(
                            reader,
                            impl.MethodDeclaration,
                            declaringType,
                            typeMatcher,
                            candidateTypes
                        ) is {} resolvedTarget {
                            result.Add(ResolvedMethodImplRow(bodyToken, bodyModule, resolvedTarget))
                        } else {
                            hasUnresolved = true
                        }
                    }
                    return (result.ToImmutable(), hasUnresolved)
                }
            )
        } catch (ex Exception) when ex is BadImageFormatException ||
            ex is InvalidDataException ||
            ex is InvalidOperationException ||
            ex is NotSupportedException ||
            ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return nil
        }
    }

    private func CollectMethodImplCandidateTypes(declaringType Type) []Type {
        let candidates = List[Type]()
        let AddUnique = func (type Type) {
            for existing in candidates {
                if AreSameClrTypeIdentity(existing, type) {
                    return
                }
            }
            candidates.Add(type)
        }
        AddUnique(declaringType)
        let visitedBases = HashSet[(Module, int32)]()
        if !ClrTypeUtilities.IsUnfinishedEmitType(declaringType) && !ClrTypeUtilities.IsTypeBuilderInstantiation(
            declaringType
        ) {
            visitedBases.Add((declaringType.Module, declaringType.MetadataToken))
        }
        var current = SafeBaseType(declaringType)
        while current != nil {
            if !ClrTypeUtilities.IsUnfinishedEmitType(current) && !ClrTypeUtilities.IsTypeBuilderInstantiation(
                current
            ) &&
                !visitedBases.Add((current.Module, current.MetadataToken)) {
                break
            }
            AddUnique(current)
            current = SafeBaseType(current)
        }
        for iface in ClrTypeUtilities.SafeGetInterfaces(declaringType) {
            AddUnique(iface)
        }
        return candidates.ToArray()
    }

    private func ResolveMethodImplMember(
        reader MetadataReader,
        handle EntityHandle,
        declaringType Type,
        typeMatcher SignatureMatcher,
        candidateTypes []Type
    ) MethodInfo? {
        const flags = BindingFlags.Instance | BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic |
        BindingFlags.DeclaredOnly
        switch handle.Kind {
            case HandleKind.MethodDefinition {
                let targetToken = MetadataTokens.GetToken(handle)
                let module = declaringType.Module
                for owner in candidateTypes {
                    if !object.ReferenceEquals(owner.Module, module) {
                        continue
                    }
                    for candidate in ClrTypeUtilities.SafeGetMethods(owner, flags) {
                        if candidate.MetadataToken == targetToken && object.ReferenceEquals(candidate.Module, module) {
                            return candidate
                        }
                    }
                }
                return nil
            }
            case HandleKind.MemberReference {
                let memberRef = reader.GetMemberReference(cast[MemberReferenceHandle](handle))
                let memberName = reader.GetString(memberRef.Name)
                let matchedOwner = TryMatch(reader, memberRef.Parent, typeMatcher, candidateTypes)
                if matchedOwner == nil {
                    return nil
                }
                let openOwner = if matchedOwner.IsGenericType && !matchedOwner.IsGenericTypeDefinition {
                    matchedOwner.GetGenericTypeDefinition()
                } else {
                    matchedOwner
                }
                // Match CoreCLR MemberRef resolution: search base types while preserving
                // generic substitutions from the referenced parent down to each ancestor (#5174).
                let visitedBases = HashSet[(Module, int32)]()
                var currentMatched Type? = matchedOwner
                var currentOpen Type? = openOwner
                while currentMatched != nil && currentOpen != nil {
                    if !ClrTypeUtilities.IsUnfinishedEmitType(currentMatched) &&
                        !ClrTypeUtilities.IsTypeBuilderInstantiation(currentMatched) && !visitedBases.Add(
                        (currentMatched.Module, currentMatched.MetadataToken)
                    ) {
                        break
                    }
                    for openCandidate in ClrTypeUtilities.SafeGetMethods(currentOpen, flags) {
                        if !string.Equals(openCandidate.Name, memberName, StringComparison.Ordinal) {
                            continue
                        }
                        let sig = memberRef.DecodeMethodSignature(
                            SignatureMatcher(
                                openOwner,
                                openCandidate,
                                requireExactModifiers: true,
                                originAssembly: declaringType.Assembly
                            ),
                            default(object)
                        )
                        if !CallingConventionMatches(sig.Header, openCandidate) {
                            continue
                        }
                        let openArity = if openCandidate.IsGenericMethod {
                            openCandidate.GetGenericArguments().Length
                        } else {
                            0
                        }
                        var openParams []ParameterInfo
                        try {
                            openParams = openCandidate.GetParameters()
                        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                            continue
                        }
                        let returnMatcher = sig.ReturnType
                        if sig.GenericParameterCount != openArity ||
                            sig.ParameterTypes.Length != openParams.Length ||
                            !TryGetModifiedSignatureType(openCandidate.ReturnParameter, out var openReturnType) ||
                            !returnMatcher(openReturnType) {
                            continue
                        }
                        var allParamsMatch = true
                        for var i = 0; i < openParams.Length; i++ {
                            let paramMatcher = sig.ParameterTypes[i]
                            if !TryGetModifiedSignatureType(openParams[i], out var openParamType) ||
                                !paramMatcher(openParamType) {
                                allParamsMatch = false
                                break
                            }
                        }
                        if allParamsMatch {
                            return if object.ReferenceEquals(currentOpen, currentMatched) {
                                openCandidate
                            } else {
                                ClrTypeUtilities.FindMetadataDefinition(
                                    currentMatched,
                                    openCandidate,
                                    flags,
                                    safeEnumeration: true
                                ) as MethodInfo ??
                                    openCandidate
                            }
                        }
                    }
                    currentMatched = SafeBaseType(currentMatched)
                    currentOpen = SafeBaseType(currentOpen)
                }
                return nil
            }
            default {
                return nil
            }
        }
    }

    private func FindBaseReuseSlotMethod(declaringType Type, method MethodInfo) MethodInfo? {
        const flags = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly
        let methodArity = if method.IsGenericMethod {
            method.GetGenericArguments().Length
        } else {
            0
        }
        var methodParams []ParameterInfo
        try {
            methodParams = method.GetParameters()
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return nil
        }
        if !TryGetModifiedSignatureType(method.ReturnParameter, out var methodReturn) {
            return nil
        }
        let methodParamTypes = [methodParams.Length]Type
        for var i = 0; i < methodParams.Length; i++ {
            if !TryGetModifiedSignatureType(methodParams[i], out var paramType) {
                return nil
            }
            methodParamTypes[i] = paramType
        }
        let visitedBases = HashSet[(Module, int32)]()
        if !ClrTypeUtilities.IsUnfinishedEmitType(declaringType) && !ClrTypeUtilities.IsTypeBuilderInstantiation(
            declaringType
        ) {
            visitedBases.Add((declaringType.Module, declaringType.MetadataToken))
        }
        var baseType = SafeBaseType(declaringType)
        while baseType != nil {
            if !ClrTypeUtilities.IsUnfinishedEmitType(baseType) && !ClrTypeUtilities.IsTypeBuilderInstantiation(
                baseType
            ) &&
                !visitedBases.Add((baseType.Module, baseType.MetadataToken)) {
                break
            }
            let canCompareTokens = !ClrTypeUtilities.IsUnfinishedEmitType(baseType) &&
                !ClrTypeUtilities.IsTypeBuilderInstantiation(baseType)
            var matchedCandidate MethodInfo? = nil
            var matchedToken int32 = -1
            for candidate in ClrTypeUtilities.SafeGetMethods(baseType, flags) {
                if candidate.IsStatic ||
                    !candidate.IsVirtual ||
                    candidate.CallingConvention != method.CallingConvention ||
                    !string.Equals(candidate.Name, method.Name, StringComparison.Ordinal) {
                    continue
                }
                let candidateArity = if candidate.IsGenericMethod {
                    candidate.GetGenericArguments().Length
                } else {
                    0
                }
                if candidateArity != methodArity {
                    continue
                }
                var candidateParams []ParameterInfo
                try {
                    candidateParams = candidate.GetParameters()
                } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                    continue
                }
                if candidateParams.Length != methodParams.Length {
                    continue
                }
                if !TryGetModifiedSignatureType(candidate.ReturnParameter, out var candidateReturn) ||
                    !SameSlotSignatureType(methodReturn, candidateReturn, method, candidate) {
                    continue
                }
                var allMatch = true
                for var i = 0; i < methodParams.Length; i++ {
                    if !TryGetModifiedSignatureType(candidateParams[i], out var candidateParamType) ||
                        !SameSlotSignatureType(methodParamTypes[i], candidateParamType, method, candidate) {
                        allMatch = false
                        break
                    }
                }
                if allMatch {
                    // Match CoreCLR's last-match virtual-slot lookup in metadata-token order
                    // when a nongeneric subclass overrides a closed generic base with colliding
                    // substituted signatures (for example Base<T>.M(T) before Base<T>.M(int)).
                    if canCompareTokens {
                        let candidateToken = candidate.MetadataToken
                        if matchedCandidate == nil || candidateToken > matchedToken {
                            matchedCandidate = candidate
                            matchedToken = candidateToken
                        }
                    } else {
                        matchedCandidate = candidate
                    }
                }
            }
            if matchedCandidate != nil {
                return matchedCandidate
            }
            baseType = SafeBaseType(baseType)
        }
        return nil
    }

    private func CallingConventionMatches(header SignatureHeader, candidate MethodInfo) bool {
        if header.IsInstance != !candidate.IsStatic {
            return false
        }
        let headerIsVarArgs = if header.CallingConvention == SignatureCallingConvention.VarArgs {
            true
        } else if header.CallingConvention == SignatureCallingConvention.Default {
            false
        } else {
            return false
        }
        let candidateIsVarArgs = (candidate.CallingConvention & CallingConventions.VarArgs) != 0
        if headerIsVarArgs != candidateIsVarArgs {
            return false
        }
        let candidateExplicitThis = (candidate.CallingConvention & CallingConventions.ExplicitThis) != 0
        return header.HasExplicitThis == candidateExplicitThis
    }

    private func TryGetModifiedSignatureType(parameter ParameterInfo, @NotNullWhen(true) out modifiedType Type?) bool {
        try {
            modifiedType = parameter.GetModifiedParameterType()
            return true
        } catch (ex Exception) when ex is NotSupportedException {
            try {
                modifiedType = ClrNullability.GetSignatureType(parameter)
                return true
            } catch (inner Exception) when ClrTypeUtilities.IsMetadataLoadFailure(inner) {
                modifiedType = nil
                return false
            }
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            modifiedType = nil
            return false
        }
    }

    /// Compares two modified signature types with custom modifiers, assembly identity,
    /// and method-generic ordinal equivalence preserved (#5174).
    private func SameSlotSignatureType(left Type?, right Type?, leftMethod MethodBase?, rightMethod MethodBase?) bool {
        if left == nil || right == nil {
            return left == right
        }
        if !SameCustomModifiers(left, right, leftMethod, rightMethod) {
            return false
        }
        let leftBase = left.UnderlyingSystemType
        let rightBase = right.UnderlyingSystemType
        if left.IsArray || right.IsArray {
            return left.IsArray &&
                right.IsArray &&
                left.IsSZArray == right.IsSZArray &&
                left.GetArrayRank() == right.GetArrayRank() &&
                SameSlotSignatureType(left.GetElementType(), right.GetElementType(), leftMethod, rightMethod)
        }
        if left.IsByRef || right.IsByRef {
            return left.IsByRef &&
                right.IsByRef &&
                SameSlotSignatureType(left.GetElementType(), right.GetElementType(), leftMethod, rightMethod)
        }
        if left.IsPointer || right.IsPointer {
            return left.IsPointer &&
                right.IsPointer &&
                SameSlotSignatureType(left.GetElementType(), right.GetElementType(), leftMethod, rightMethod)
        }
        if left.IsFunctionPointer || right.IsFunctionPointer {
            return left.IsFunctionPointer &&
                right.IsFunctionPointer &&
                SameSlotFunctionPointer(left, right, leftMethod, rightMethod)
        }
        if leftBase.IsGenericParameter || rightBase.IsGenericParameter {
            return leftBase.IsGenericParameter && rightBase.IsGenericParameter && ClrTypeUtilities.IsSameAsCore(
                leftBase,
                rightBase,
                leftMethod,
                rightMethod
            )
        }
        if leftBase.IsGenericType || rightBase.IsGenericType {
            if !leftBase.IsGenericType ||
                !rightBase.IsGenericType ||
                leftBase.IsGenericTypeDefinition != rightBase.IsGenericTypeDefinition {
                return false
            }
            if !leftBase.IsGenericTypeDefinition {
                if !SameNominalTypeDefinition(
                    leftBase.GetGenericTypeDefinition(),
                    rightBase.GetGenericTypeDefinition()
                ) {
                    return false
                }
                let leftArgs = left.GetGenericArguments()
                let rightArgs = right.GetGenericArguments()
                if leftArgs.Length != rightArgs.Length {
                    return false
                }
                for var i = 0; i < leftArgs.Length; i++ {
                    if !SameSlotSignatureType(leftArgs[i], rightArgs[i], leftMethod, rightMethod) {
                        return false
                    }
                }
                return true
            }
        }
        return SameNominalTypeDefinition(leftBase, rightBase)
    }

    private func SameCustomModifiers(left Type, right Type, leftMethod MethodBase?, rightMethod MethodBase?) bool {
        let leftModified = !object.ReferenceEquals(left, left.UnderlyingSystemType)
        let rightModified = !object.ReferenceEquals(right, right.UnderlyingSystemType)
        if !leftModified && !rightModified {
            return true
        }
        let leftReq = if leftModified {
            left.GetRequiredCustomModifiers()
        } else {
            Array.Empty[Type]()
        }
        let rightReq = if rightModified {
            right.GetRequiredCustomModifiers()
        } else {
            Array.Empty[Type]()
        }
        if leftReq.Length != rightReq.Length {
            return false
        }
        for var i = 0; i < leftReq.Length; i++ {
            if !SameSlotSignatureType(leftReq[i], rightReq[i], leftMethod, rightMethod) {
                return false
            }
        }
        let leftOpt = if leftModified {
            left.GetOptionalCustomModifiers()
        } else {
            Array.Empty[Type]()
        }
        let rightOpt = if rightModified {
            right.GetOptionalCustomModifiers()
        } else {
            Array.Empty[Type]()
        }
        if leftOpt.Length != rightOpt.Length {
            return false
        }
        for var i = 0; i < leftOpt.Length; i++ {
            if !SameSlotSignatureType(leftOpt[i], rightOpt[i], leftMethod, rightMethod) {
                return false
            }
        }
        return true
    }

    private func SameSlotFunctionPointer(left Type, right Type, leftMethod MethodBase?, rightMethod MethodBase?) bool {
        try {
            if left.IsUnmanagedFunctionPointer != right.IsUnmanagedFunctionPointer {
                return false
            }
            let leftConventions = left.GetFunctionPointerCallingConventions()
            let rightConventions = right.GetFunctionPointerCallingConventions()
            if leftConventions.Length != rightConventions.Length {
                return false
            }
            for var i = 0; i < leftConventions.Length; i++ {
                if !SameSlotSignatureType(leftConventions[i], rightConventions[i], leftMethod, rightMethod) {
                    return false
                }
            }
            if !SameSlotSignatureType(
                left.GetFunctionPointerReturnType(),
                right.GetFunctionPointerReturnType(),
                leftMethod,
                rightMethod
            ) {
                return false
            }
            let leftParams = left.GetFunctionPointerParameterTypes()
            let rightParams = right.GetFunctionPointerParameterTypes()
            if leftParams.Length != rightParams.Length {
                return false
            }
            for var i = 0; i < leftParams.Length; i++ {
                if !SameSlotSignatureType(leftParams[i], rightParams[i], leftMethod, rightMethod) {
                    return false
                }
            }
            return true
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) || ex is InvalidOperationException {
            return false
        }
    }

    private func SameNominalTypeDefinition(left Type, right Type) bool {
        if object.ReferenceEquals(left, right) {
            return true
        }
        if !ClrTypeUtilities.IsUnfinishedEmitType(left) && !ClrTypeUtilities.IsUnfinishedEmitType(right) &&
            !ClrTypeUtilities.IsTypeBuilderInstantiation(left) && !ClrTypeUtilities.IsTypeBuilderInstantiation(right) {
            if ClrTypeUtilities.IsMetadataLoadContextMember(left) == ClrTypeUtilities.IsMetadataLoadContextMember(
                right
            ) {
                return left.MetadataToken == right.MetadataToken && object.ReferenceEquals(left.Module, right.Module)
            }
        }
        return string.Equals(left.FullName, right.FullName, StringComparison.Ordinal) && string.Equals(
            left.Assembly.FullName,
            right.Assembly.FullName,
            StringComparison.Ordinal
        )
    }

    private func SafeBaseType(type Type) Type? {
        try {
            return type.BaseType
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) || ex is NotSupportedException {
            return nil
        }
    }

    private func ReadInterfaces(declaration Type) ImmutableArray[
        (Layout Type, Flags ImmutableArray[uint8], TupleNames ImmutableArray[string?])
    ] {
        if !TryOpenSignatureMetadata(declaration.Assembly, out var metadata) {
            throw InvalidDataException("interface annotations require an available metadata image")
        }
        return metadata.Read(
            (reader MetadataReader) -> {
                let definition = reader.GetTypeDefinition(
                    MetadataTokens.TypeDefinitionHandle(declaration.MetadataToken & 0xffffff)
                )
                let matcher = SignatureMatcher(declaration, nil)
                let candidates = declaration.GetInterfaces()
                let result = ImmutableArray.CreateBuilder[
                    (Layout Type, Flags ImmutableArray[uint8], TupleNames ImmutableArray[string?])
                ]()
                for handle in definition.GetInterfaceImplementations() {
                    let row = reader.GetInterfaceImplementation(handle)
                    let attrs = row.GetCustomAttributes()
                    result.Add(
                        (
                            Match(reader, row.Interface, matcher, candidates),
                            ReadFlags(reader, attrs, declaration),
                            ReadTupleElementNames(reader, attrs)
                        )
                    )
                }
                return result.ToImmutable()
            }
        )
    }

    internal func Constraints(parameter Type) ImmutableArray[
        (Layout Type, Flags ImmutableArray[uint8], TupleNames ImmutableArray[string?])
    ] {
        if !TryOpenSignatureMetadata(parameter.Assembly, out var metadata) {
            throw InvalidDataException("constraint annotations require an available metadata image")
        }
        return metadata.Read(
            (reader MetadataReader) -> {
                let definition = reader.GetGenericParameter(
                    MetadataTokens.GenericParameterHandle(parameter.MetadataToken & 0xffffff)
                )
                let enclosing MemberInfo = parameter.DeclaringMethod ?? cast[MemberInfo](parameter.DeclaringType!!)
                let matcher = SignatureMatcher(parameter.DeclaringType!!, parameter.DeclaringMethod)
                let candidates = parameter.GetGenericParameterConstraints()
                let result = ImmutableArray.CreateBuilder[
                    (Layout Type, Flags ImmutableArray[uint8], TupleNames ImmutableArray[string?])
                ]()
                for handle in definition.GetConstraints() {
                    let row = reader.GetGenericParameterConstraint(handle)
                    let attrs = row.GetCustomAttributes()
                    result.Add(
                        (
                            Match(reader, row.Type, matcher, candidates),
                            ReadFlags(reader, attrs, enclosing),
                            ReadTupleElementNames(reader, attrs)
                        )
                    )
                }
                return result.ToImmutable()
            }
        )
    }

    internal func TryGetInterfaceSlotOverrideIsAbstract(
        derivedInterface Type,
        slotOwner Type,
        slot MethodInfo,
        matchesSlotOwner(Type) -> bool,
        out isAbstract bool
    ) bool {
        isAbstract = false
        let candidates = derivedInterface.GetInterfaces()
        if !candidates.Any(matchesSlotOwner) {
            return false
        }
        using let image = ReferenceResolver.OpenAssemblyImage(derivedInterface.Assembly)
        if image == nil {
            return false
        }
        using let pe = PEReader(image)
        if !pe.HasMetadata {
            return false
        }
        let reader = pe.GetMetadataReader()
        let definition = reader.GetTypeDefinition(
            MetadataTokens.TypeDefinitionHandle(derivedInterface.MetadataToken & 0xffffff)
        )
        let methodImpls = definition.GetMethodImplementations()
        if methodImpls.Count == 0 {
            return false
        }
        let ifaceMatcher = SignatureMatcher(derivedInterface, nil)
        let slotParams = slot.GetParameters()
        let slotGenericArity = if slot.IsGenericMethod {
            slot.GetGenericArguments().Length
        } else {
            0
        }
        for handle in methodImpls {
            let impl = reader.GetMethodImplementation(handle)
            if impl.MethodBody.Kind != HandleKind.MethodDefinition {
                continue
            }
            var matchesSlot = false
            switch impl.MethodDeclaration.Kind {
                case HandleKind.MethodDefinition {
                    matchesSlot = derivedInterface.Module == slot.Module && MetadataTokens.GetToken(
                        impl.MethodDeclaration
                    ) == slot.MetadataToken &&
                        matchesSlotOwner(slotOwner)
                }
                case HandleKind.MemberReference {
                    let memberRef = reader.GetMemberReference(cast[MemberReferenceHandle](impl.MethodDeclaration))
                    if reader.GetString(memberRef.Name) != slot.Name {
                        continue
                    }
                    let matchedIface = TryMatch(reader, memberRef.Parent, ifaceMatcher, candidates)
                    if matchedIface == nil || !matchesSlotOwner(matchedIface) {
                        continue
                    }
                    let sig = memberRef.DecodeMethodSignature(SignatureMatcher(slotOwner, slot), default(object))
                    let returnMatcher = sig.ReturnType
                    if sig.GenericParameterCount != slotGenericArity ||
                        sig.ParameterTypes.Length != slotParams.Length ||
                        !returnMatcher(ClrNullability.GetSignatureType(slot.ReturnParameter)) {
                        continue
                    }
                    var allParamsMatch = true
                    for var i = 0; i < slotParams.Length; i++ {
                        let paramMatcher = sig.ParameterTypes[i]
                        if !paramMatcher(ClrNullability.GetSignatureType(slotParams[i])) {
                            allParamsMatch = false
                            break
                        }
                    }
                    matchesSlot = allParamsMatch
                }
                default { }
            }
            if matchesSlot {
                let bodyDef = reader.GetMethodDefinition(cast[MethodDefinitionHandle](impl.MethodBody))
                isAbstract = (bodyDef.Attributes & MethodAttributes.Abstract) != 0
                return true
            }
        }
        return false
    }

    private func TryMatch(
        reader MetadataReader,
        handle EntityHandle,
        matcher SignatureMatcher,
        candidates []Type
    ) Type? {
        let predicate = switch handle.Kind {
            case HandleKind.TypeSpecification:
            reader.GetTypeSpecification(cast[TypeSpecificationHandle](handle)).DecodeSignature(matcher, default(object))
            case HandleKind.TypeDefinition: matcher.GetTypeFromDefinition(reader, cast[TypeDefinitionHandle](handle), 0)
            case HandleKind.TypeReference: matcher.GetTypeFromReference(reader, cast[TypeReferenceHandle](handle), 0)
            default: default(Func[Type, bool]?)
        }
        if predicate == nil {
            return nil
        }
        let matches = candidates.Where(predicate).ToArray()
        return if matches.Length == 1 {
            matches[0]
        } else {
            default(Type?)
        }
    }

    private func Match(reader MetadataReader, handle EntityHandle, matcher SignatureMatcher, candidates []Type) Type {
        let predicate = switch handle.Kind {
            case HandleKind.TypeSpecification:
            reader.GetTypeSpecification(cast[TypeSpecificationHandle](handle)).DecodeSignature(matcher, default(object))
            case HandleKind.TypeDefinition: matcher.GetTypeFromDefinition(reader, cast[TypeDefinitionHandle](handle), 0)
            case HandleKind.TypeReference: matcher.GetTypeFromReference(reader, cast[TypeReferenceHandle](handle), 0)
            default: throw InvalidDataException("unsupported CLR relationship signature")
        }
        let matches = candidates.Where(predicate).ToArray()
        if matches.Length != 1 {
            throw InvalidDataException("ambiguous or unresolved CLR relationship signature")
        }
        return matches[0]
    }

    private func ReadFlags(
        reader MetadataReader,
        attributes CustomAttributeHandleCollection,
        enclosing MemberInfo
    ) ImmutableArray[uint8] {
        var flags = default(ImmutableArray[uint8])
        for handle in attributes {
            let attribute = reader.GetCustomAttribute(handle)
            if !FixedArrayAbi.TryReadCustomAttributeTypeName(
                reader,
                attribute.Constructor,
                out var attrNs,
                out var attrName,
                out _
            ) ||
                attrNs != "System.Runtime.CompilerServices" ||
                attrName != "NullableAttribute" {
                continue
            }
            if !flags.IsDefault {
                throw InvalidDataException("duplicate relationship nullability metadata")
            }
            var blob = reader.GetBlobReader(attribute.Value)
            if blob.ReadUInt16() != 1 {
                throw InvalidDataException("malformed relationship nullability metadata")
            }
            let count = if blob.RemainingBytes == 3 {
                1
            } else {
                blob.ReadInt32()
            }
            if count < 0 || count > blob.RemainingBytes - 2 {
                throw InvalidDataException("malformed relationship nullability metadata")
            }
            let values = ImmutableArray.CreateBuilder[uint8](count)
            for var index = 0; index < count; index++ {
                let value = blob.ReadByte()
                if value > 2 {
                    throw InvalidDataException("unsupported relationship nullability flag")
                }
                values.Add(value)
            }
            if blob.RemainingBytes != 2 || blob.ReadUInt16() != 0 {
                throw InvalidDataException("malformed relationship nullability metadata")
            }
            flags = values.MoveToImmutable()
        }
        return if flags.IsDefault {
            ClrNullability.ReadNullableContext(enclosing)
        } else {
            flags
        }
    }

    private func ReadTupleElementNames(
        reader MetadataReader,
        attributes CustomAttributeHandleCollection
    ) ImmutableArray[string?] {
        for handle in attributes {
            let attribute = reader.GetCustomAttribute(handle)
            if !FixedArrayAbi.TryReadCustomAttributeTypeName(
                reader,
                attribute.Constructor,
                out var attrNs,
                out var attrName,
                out _
            ) ||
                attrNs != "System.Runtime.CompilerServices" ||
                attrName != "TupleElementNamesAttribute" {
                continue
            }
            try {
                var blob = reader.GetBlobReader(attribute.Value)
                if blob.RemainingBytes < 6 || blob.ReadUInt16() != 1 {
                    return ImmutableArray[string?].Empty
                }
                let count = blob.ReadInt32()
                if count <= 0 || count > blob.RemainingBytes {
                    return ImmutableArray[string?].Empty
                }
                let names = ImmutableArray.CreateBuilder[string?](count)
                for var index = 0; index < count; index++ {
                    names.Add(blob.ReadSerializedString())
                }
                return names.MoveToImmutable()
            } catch (BadImageFormatException) {
                return ImmutableArray[string?].Empty
            } catch (ArgumentOutOfRangeException) {
                return ImmutableArray[string?].Empty
            }
        }
        return ImmutableArray[string?].Empty
    }

    private func TypeName(reader MetadataReader, handle EntityHandle) string {
        if handle.Kind == HandleKind.TypeReference {
            let type = reader.GetTypeReference(cast[TypeReferenceHandle](handle))
            return if type.ResolutionScope.Kind == HandleKind.TypeReference {
                TypeName(reader, type.ResolutionScope) + "+" + reader.GetString(type.Name)
            } else {
                QualifiedName(reader.GetString(type.Namespace), reader.GetString(type.Name))
            }
        }
        if handle.Kind == HandleKind.TypeDefinition {
            let type = reader.GetTypeDefinition(cast[TypeDefinitionHandle](handle))
            return if !type.GetDeclaringType().IsNil {
                TypeName(reader, type.GetDeclaringType()) + "+" + reader.GetString(type.Name)
            } else {
                QualifiedName(reader.GetString(type.Namespace), reader.GetString(type.Name))
            }
        }
        return ""
    }

    private func QualifiedName(namespaceName string, name string) string ->
    if namespaceName.Length == 0 {
        name
    } else {
        namespaceName + "." + name
    }

    private func ScopeName(reader MetadataReader, handle EntityHandle, owner Assembly) string {
        if handle.Kind == HandleKind.TypeReference {
            let type = reader.GetTypeReference(cast[TypeReferenceHandle](handle))
            if type.ResolutionScope.Kind == HandleKind.AssemblyReference {
                return reader.GetString(
                    reader.GetAssemblyReference(cast[AssemblyReferenceHandle](type.ResolutionScope)).Name
                )
            }
            if type.ResolutionScope.Kind == HandleKind.TypeReference {
                return ScopeName(reader, type.ResolutionScope, owner)
            }
        }
        return owner.GetName().Name!!
    }

    private func HasForwardedIdentity(origin Assembly, assemblyScope string, actual Type) bool {
        let actualAssemblyName = actual.Assembly.GetName().Name
        if string.Equals(assemblyScope, actualAssemblyName, StringComparison.OrdinalIgnoreCase) {
            return true
        }
        // CLR nested identities follow the forwarder of their outermost declaring type.
        var forwarded = actual
        while forwarded.DeclaringType is {} declaring {
            forwarded = declaring
        }
        let forwardedFullName = forwarded.FullName
        var curOrigin = origin
        var curScope = assemblyScope
        for var depth = 0; depth < 32; depth++ {
            if !TryOpenReferencedMetadata(curOrigin, curScope, actual, out var metadata, out var nextOrigin) {
                return false
            }
            let nextScope = metadata.Read(
                (reader MetadataReader) -> {
                    for handle in reader.ExportedTypes {
                        let exported = reader.GetExportedType(handle)
                        if QualifiedName(
                            reader.GetString(exported.Namespace),
                            reader.GetString(exported.Name)
                        ) != forwardedFullName ||
                            !exported.IsForwarder ||
                            exported.Implementation.Kind != HandleKind.AssemblyReference {
                            continue
                        }
                        let target = reader.GetAssemblyReference(cast[AssemblyReferenceHandle](exported.Implementation))
                        return reader.GetString(target.Name)
                    }
                    return default(string?)
                }
            )
            if nextScope == nil {
                return false
            }
            if string.Equals(nextScope, actualAssemblyName, StringComparison.OrdinalIgnoreCase) {
                return true
            }
            if nextOrigin != nil {
                curOrigin = nextOrigin
            }
            curScope = nextScope
        }
        throw InvalidDataException("type-forwarder chain exceeds the metadata complexity limit")
    }

    private func TryOpenReferencedMetadata(
        origin Assembly,
        assemblyScope string,
        actual Type,
        @NotNullWhen(true) out metadata ReferenceResolver.AssemblyMetadataImage?,
        out resolvedOrigin Assembly?
    ) bool {
        if ReferenceResolver.TryCaptureReferencedAssemblyMetadata(
            origin,
            assemblyScope,
            out metadata,
            out resolvedOrigin
        ) {
            return true
        }
        resolvedOrigin = nil
        try {
            let actualLocation = actual.Assembly.Location
            if !string.IsNullOrEmpty(actualLocation) && Path.GetDirectoryName(actualLocation) is {} dir {
                let candidate = Path.Combine(dir, assemblyScope + ".dll")
                if File.Exists(candidate) {
                    metadata = ReferenceResolver.AssemblyMetadataImage(
                        File.ReadAllBytes(candidate),
                        isRawMetadata: false
                    )
                    return true
                }
            }
        } catch (Exception) { }
        metadata = nil
        return false
    }

    private class SignatureMatcher : ISignatureTypeProvider[Func[Type, bool], object] {
        private let origin Assembly
        private let coreAssembly Assembly?
        private let typeArguments []Type
        private let methodArguments []Type
        private let requireExactModifiers bool
        private let modified System
            .Collections
            .Generic
            .Dictionary[
            Func[Type, bool],
            (
                Core Func[Type, bool],
                Required ImmutableArray[Func[Type, bool]],
                Optional ImmutableArray[Func[Type, bool]]
            )
        ]
        private var depth int32

        internal init(
            declaration Type,
            method MethodBase?,
            requireExactModifiers bool = false,
            originAssembly Assembly? = nil
        ) {
            origin = originAssembly ?? declaration.Assembly
            coreAssembly = ResolveCoreAssembly(declaration)
            typeArguments = declaration.GetGenericArguments()
            methodArguments = method?.GetGenericArguments() ?? []Type{}
            this.requireExactModifiers = requireExactModifiers
            modified = System
                .Collections
                .Generic
                .Dictionary[
                Func[Type, bool],
                (
                    Core Func[Type, bool],
                    Required ImmutableArray[Func[Type, bool]],
                    Optional ImmutableArray[Func[Type, bool]]
                )
            ]()
        }

        private func Plain(core Func[Type, bool]) Func[Type, bool] {
            let result = func (actual Type) bool {
                if !core(actual) {
                    return false
                }
                if object.ReferenceEquals(actual, actual.UnderlyingSystemType) {
                    return true
                }
                return actual.GetRequiredCustomModifiers().Length == 0 &&
                    actual.GetOptionalCustomModifiers().Length == 0
            }
            modified[result] = (core, ImmutableArray[Func[Type, bool]].Empty, ImmutableArray[Func[Type, bool]].Empty)
            return result
        }

        func GetTypeFromDefinition(reader MetadataReader, handle TypeDefinitionHandle, rawTypeKind uint8) Func[
            Type,
            bool
        ] ->
        Named(reader, handle)

        func GetTypeFromReference(reader MetadataReader, handle TypeReferenceHandle, rawTypeKind uint8) Func[
            Type,
            bool
        ] ->
        Named(reader, handle)

        private func Named(reader MetadataReader, handle EntityHandle) Func[Type, bool] {
            let name = TypeName(reader, handle)
            let assemblyScope = ScopeName(reader, handle, origin)
            return Plain(
                (actual Type) -> actual.UnderlyingSystemType.FullName == name &&
                    HasForwardedIdentity(origin, assemblyScope, actual.UnderlyingSystemType)
            )
        }

        func GetTypeFromSpecification(
            reader MetadataReader,
            context object,
            handle TypeSpecificationHandle,
            rawTypeKind uint8
        ) Func[Type, bool] {
            if depth++ >= 256 {
                throw InvalidDataException("CLR relationship signature exceeds the metadata complexity limit")
            }
            try {
                return reader.GetTypeSpecification(handle).DecodeSignature(this, context)
            } finally {
                depth--
            }
        }

        func GetGenericInstantiation(genericType Func[Type, bool], arguments ImmutableArray[Func[Type, bool]]) Func[
            Type,
            bool
        ] ->
        Plain(
            func (actual Type) bool {
                let underlying = actual.UnderlyingSystemType
                if !underlying.IsGenericType || !genericType(underlying.GetGenericTypeDefinition()) {
                    return false
                }
                let actualArguments = actual.GetGenericArguments()
                if actualArguments.Length != arguments.Length {
                    return false
                }
                for var index = 0; index < arguments.Length; index++ {
                    let argumentMatcher = arguments[index]
                    if !argumentMatcher(actualArguments[index]) {
                        return false
                    }
                }
                return true
            }
        )

        func GetGenericTypeParameter(context object, index int32) Func[Type, bool] ->
        Plain((actual Type) -> index < typeArguments.Length && SameTypeOrParameter(actual, typeArguments[index]))

        func GetGenericMethodParameter(context object, index int32) Func[Type, bool] ->
        Plain((actual Type) -> index < methodArguments.Length && SameTypeOrParameter(actual, methodArguments[index]))

        private func SameTypeOrParameter(actual Type, expected Type) bool ->
        if actual.IsGenericParameter || expected.IsGenericParameter {
            actual.UnderlyingSystemType == expected.UnderlyingSystemType
        } else {
            ClrTypeUtilities.AreSame(actual, expected)
        }

        func GetPrimitiveType(code PrimitiveTypeCode) Func[Type, bool] ->
        Plain(
            (actual Type) -> actual.UnderlyingSystemType.FullName == "System." + code.ToString() &&
                IsCoreLibraryType(actual.UnderlyingSystemType)
        )

        private func IsCoreLibraryType(actualType Type) bool {
            if coreAssembly != nil {
                return object.ReferenceEquals(actualType.Assembly, coreAssembly)
            }
            return IsCoreLibraryAssembly(actualType.Assembly)
        }

        private func ResolveCoreAssembly(declaration Type) Assembly? {
            let visited = HashSet[(Module, int32)]()
            var walk Type? = declaration
            while walk != nil {
                if !ClrTypeUtilities.IsUnfinishedEmitType(walk) && !ClrTypeUtilities.IsTypeBuilderInstantiation(walk) &&
                    !visited.Add((walk.Module, walk.MetadataToken)) {
                    return nil
                }
                let baseType = SafeBaseType(walk)
                if baseType == nil {
                    return if !walk.IsInterface && string.Equals(
                        walk.FullName,
                        "System.Object",
                        StringComparison.Ordinal
                    ) &&
                        IsCoreLibraryAssembly(walk.Assembly) {
                        walk.Assembly
                    } else {
                        nil
                    }
                }
                walk = baseType
            }
            return nil
        }

        private func IsCoreLibraryAssembly(assembly Assembly) bool {
            let objectType = assembly.GetType("System.Object", false)
            if objectType == nil || !object.ReferenceEquals(objectType.Assembly, assembly) {
                return false
            }
            try {
                return objectType.BaseType == nil
            } catch (Exception) {
                return false
            }
        }

        func GetSZArrayType(element Func[Type, bool]) Func[Type, bool] ->
        Plain((actual Type) -> actual.IsSZArray && element(actual.GetElementType()!!))

        func GetArrayType(element Func[Type, bool], shape ArrayShape) Func[Type, bool] ->
        Plain(
            (actual Type) -> actual.IsArray && !actual.IsSZArray && actual.GetArrayRank() == shape.Rank &&
                element(actual.GetElementType()!!)
        )

        func GetByReferenceType(element Func[Type, bool]) Func[Type, bool] ->
        Plain((actual Type) -> actual.IsByRef && element(actual.GetElementType()!!))

        func GetPointerType(element Func[Type, bool]) Func[Type, bool] ->
        Plain((actual Type) -> actual.IsPointer && element(actual.GetElementType()!!))

        func GetModifiedType(modifier Func[Type, bool], unmodifiedType Func[Type, bool], isRequired bool) Func[
            Type,
            bool
        ] {
            let baseInfo = if modified.TryGetValue(unmodifiedType, out var existing) {
                existing
            } else {
                (
                    Core: unmodifiedType,
                    Required: ImmutableArray[Func[Type, bool]].Empty,
                    Optional: ImmutableArray[Func[Type, bool]].Empty
                )
            }
            // SignatureDecoder invokes GetModifiedType inner-to-outer (reverse blob order), which matches
            // the reverse-blob order returned by reflection's GetRequiredCustomModifiers()/GetOptionalCustomModifiers()
            // (see MetadataModifiedTypeSymbol.gs). Append so ModifiersMatch aligns element-for-element.
            let required = if isRequired {
                baseInfo.Required.Add(modifier)
            } else {
                baseInfo.Required
            }
            let optional = if isRequired {
                baseInfo.Optional
            } else {
                baseInfo.Optional.Add(modifier)
            }
            let core = baseInfo.Core
            let result = func (actual Type) bool {
                if !core(actual) {
                    return false
                }
                if object.ReferenceEquals(actual, actual.UnderlyingSystemType) {
                    return !requireExactModifiers || (required.Length == 0 && optional.Length == 0)
                }
                return ModifiersMatch(required, actual.GetRequiredCustomModifiers()) &&
                    ModifiersMatch(optional, actual.GetOptionalCustomModifiers())
            }
            modified[result] = (core, required, optional)
            return result
        }

        private func ModifiersMatch(expected ImmutableArray[Func[Type, bool]], actual []Type) bool {
            if expected.Length != actual.Length {
                return false
            }
            for var index = 0; index < expected.Length; index++ {
                let matcher = expected[index]
                if !matcher(actual[index]) {
                    return false
                }
            }
            return true
        }

        func GetPinnedType(element Func[Type, bool]) Func[Type, bool] -> element

        func GetFunctionPointerType(signature MethodSignature[Func[Type, bool]]) Func[Type, bool] ->
        Plain(
            func (actual Type) bool {
                if !actual.IsFunctionPointer ||
                    signature.Header.IsInstance ||
                    signature.Header.HasExplicitThis ||
                    signature.GenericParameterCount != 0 {
                    return false
                }
                let actualParams = actual.GetFunctionPointerParameterTypes()
                let returnMatcher = signature.ReturnType
                if actualParams.Length != signature.ParameterTypes.Length ||
                    signature.RequiredParameterCount != actualParams.Length ||
                    !CallingConventionMatches(signature.Header.CallingConvention, actual) ||
                    !returnMatcher(actual.GetFunctionPointerReturnType()) {
                    return false
                }
                for var index = 0; index < actualParams.Length; index++ {
                    let paramMatcher = signature.ParameterTypes[index]
                    if !paramMatcher(actualParams[index]) {
                        return false
                    }
                }
                return true
            }
        )

        private func CallingConventionMatches(convention SignatureCallingConvention, actual Type) bool {
            return switch convention {
                case SignatureCallingConvention.Default: !actual.IsUnmanagedFunctionPointer
                case SignatureCallingConvention.CDecl:
                LegacyUnmanagedConventionMatches(actual, "System.Runtime.CompilerServices.CallConvCdecl")
                case SignatureCallingConvention.StdCall:
                LegacyUnmanagedConventionMatches(actual, "System.Runtime.CompilerServices.CallConvStdcall")
                case SignatureCallingConvention.ThisCall:
                LegacyUnmanagedConventionMatches(actual, "System.Runtime.CompilerServices.CallConvThiscall")
                case SignatureCallingConvention.FastCall:
                LegacyUnmanagedConventionMatches(actual, "System.Runtime.CompilerServices.CallConvFastcall")
                case SignatureCallingConvention.Unmanaged:
                actual.IsUnmanagedFunctionPointer &&
                    (
                        actual.GetFunctionPointerCallingConventions().Length == 0 ||
                            HasCallConvModifier(actual.GetFunctionPointerReturnType())
                    )
                default: false
            }
        }

        private func LegacyUnmanagedConventionMatches(actual Type, expectedFullName string) bool {
            if !actual.IsUnmanagedFunctionPointer || HasCallConvModifier(actual.GetFunctionPointerReturnType()) {
                return false
            }
            let conventions = actual.GetFunctionPointerCallingConventions()
            return conventions.Length == 1 && conventions[0].FullName == expectedFullName
        }

        private func HasCallConvModifier(returnType Type) bool {
            if object.ReferenceEquals(returnType, returnType.UnderlyingSystemType) {
                return false
            }
            for modifier in returnType.GetOptionalCustomModifiers() {
                if modifier.FullName?.StartsWith(
                    "System.Runtime.CompilerServices.CallConv",
                    StringComparison.Ordinal
                ) == true {
                    return true
                }
            }
            return false
        }
    }
}
