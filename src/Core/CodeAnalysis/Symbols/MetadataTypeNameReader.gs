// <copyright file="MetadataTypeNameReader.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Runtime.InteropServices
import System.Text

/// Reads the full names of the types of an assembly from its metadata tables.
/// No (cref:Type) is created.
/// @remarks The defined names are the names that `Assembly.GetTypes()` reports through a
/// (cref:System.Reflection.MetadataLoadContext). They follow the type-definition table
/// without the `<Module>` row. A nested type is spelled `Outer+Inner`.
/// The forwarded names are the top-level exported types that forward to another assembly.
/// Reflection reports a forward only when its target loads.
/// It then adds the public nested types of the type that the forward resolves to.
/// The caller checks the target and adds the nested types (see (cref:ReferenceResolver)).
/// (cref:TryReadNames) refuses an image with a name that reflection escapes.
/// The caller then reads that assembly through reflection.
/// (cref:ReadAllNames) spells such a name as reflection does and never refuses (ADR-0209).
internal shared class MetadataTypeNameReader {
    // Characters that reflection escapes with a backslash in Type.FullName.
    private let SpecialNameCharacters SearchValues[char] = SearchValues.Create(",+&*[]\\")

    /// Reads the defined and forwarded type names of [`image`](paramref).
    /// @param image The assembly image.
    /// @param defined Receives the defined type names, in order.
    /// @param forwarded Receives each forwarded type name with the simple name of the
    /// assembly it is forwarded to, in order.
    /// @param publicNested Receives, for each defined type, the names of its public nested types
    /// in table order.
    /// @returns `true` when the image was read completely. `false` means the
    /// caller must enumerate the assembly through reflection and discard the
    /// collections, whose contents are then incomplete.
    func TryReadNames(
        image []uint8,
        defined List[string],
        forwarded List[KeyValuePair[string, string]],
        publicNested Dictionary[string, List[string]]
    ) bool -> TryReadNames(image, defined, forwarded, publicNested, out _)

    /// Reads the defined and forwarded type names of [`image`](paramref), distinguishing
    /// a valid image whose names need reflection escaping (`malformed == false`) from
    /// malformed metadata (`malformed == true`, such as a cyclic `NestedClass` table) so
    /// callers never fall back to unbounded reflection on malformed metadata.
    func TryReadNames(
        image []uint8,
        defined List[string],
        forwarded List[KeyValuePair[string, string]],
        publicNested Dictionary[string, List[string]],
        out malformed bool
    ) bool {
        malformed = false
        try {
            using let peReader = PEReader(ImmutableCollectionsMarshal.AsImmutableArray(image))
            if !peReader.HasMetadata {
                malformed = true
                ClearPartialResults(defined, forwarded, publicNested, nil)
                return false
            }
            let reader = peReader.GetMetadataReader()
            if ReadCore(reader, defined, forwarded, publicNested, nil, false) {
                return true
            }
            ClearPartialResults(defined, forwarded, publicNested, nil)
            // Validate remaining rows with escaped spelling before allowing reflection fallback,
            // so malformed metadata (such as a cyclic NestedClass row after an escaped name) sets
            // malformed = true instead of falling back to unbounded reflection.
            if !ReadCore(reader, defined, forwarded, publicNested, nil, true) {
                malformed = true
            }
            ClearPartialResults(defined, forwarded, publicNested, nil)
            return false
        } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
            malformed = true
            ClearPartialResults(defined, forwarded, publicNested, nil)
            return false
        }
    }

    /// Reads all defined and forwarded type names of [`image`](paramref), spelling names
    /// that reflection escapes directly from metadata (ADR-0209 section 5).
    /// Returns `false` and clears all output collections when the metadata is malformed.
    func TryReadAllNames(
        image []uint8,
        defined List[string],
        forwarded List[KeyValuePair[string, string]],
        publicNested Dictionary[string, List[string]]
    ) bool {
        try {
            using let peReader = PEReader(ImmutableCollectionsMarshal.AsImmutableArray(image))
            if !peReader.HasMetadata {
                ClearPartialResults(defined, forwarded, publicNested, nil)
                return false
            }
            if ReadCore(peReader.GetMetadataReader(), defined, forwarded, publicNested, nil, true) {
                return true
            }
            ClearPartialResults(defined, forwarded, publicNested, nil)
            return false
        } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
            ClearPartialResults(defined, forwarded, publicNested, nil)
            return false
        }
    }

    func TryReadAllNames(
        reader MetadataReader,
        defined List[string],
        forwarded List[KeyValuePair[string, string]],
        publicNested Dictionary[string, List[string]]
    ) bool {
        try {
            if ReadCore(reader, defined, forwarded, publicNested, nil, true) {
                return true
            }
            ClearPartialResults(defined, forwarded, publicNested, nil)
            return false
        } catch (ex Exception) when ex is BadImageFormatException || ex is InvalidOperationException {
            ClearPartialResults(defined, forwarded, publicNested, nil)
            return false
        }
    }

    /// Reads the defined and forwarded type names of an open metadata reader.
    /// A name that reflection escapes is spelled as reflection spells it (ADR-0209 section 5).
    /// @param reader The metadata reader of the assembly.
    /// @param defined Receives the defined type names, in order.
    /// @param forwarded Receives each forwarded type name with the simple name of the
    /// assembly it is forwarded to, in order.
    /// @param publicNested Receives, for each defined type, the names of its public nested types
    /// in table order.
    /// @param definedHandles Receives the type definition of each defined name, in the same order.
    /// @exception BadImageFormatException The metadata is malformed.
    func ReadAllNames(
        reader MetadataReader,
        defined List[string],
        forwarded List[KeyValuePair[string, string]],
        publicNested Dictionary[string, List[string]],
        definedHandles List[TypeDefinitionHandle]
    ) {
        try {
            if !ReadCore(reader, defined, forwarded, publicNested, definedHandles, true) {
                ClearPartialResults(defined, forwarded, publicNested, definedHandles)
                throw BadImageFormatException("Metadata type names could not be read.")
            }
        } catch (Exception) {
            ClearPartialResults(defined, forwarded, publicNested, definedHandles)
            rethrow
        }
    }

    private func ClearPartialResults(
        defined List[string],
        forwarded List[KeyValuePair[string, string]],
        publicNested Dictionary[string, List[string]],
        definedHandles List[TypeDefinitionHandle]?
    ) {
        defined.Clear()
        forwarded.Clear()
        publicNested.Clear()
        definedHandles?.Clear()
    }

    /// Spells an identifier as reflection spells it in a full name.
    /// Reflection puts a backslash before each of the characters `,+&*[]\`.
    /// @param name The metadata name of a type or a namespace.
    /// @returns The escaped name.
    func Escape(name string) string {
        if name.AsSpan().IndexOfAny(SpecialNameCharacters) < 0 {
            return name
        }
        let builder = StringBuilder(name.Length + 2)
        for c in name {
            if SpecialNameCharacters.Contains(c) {
                builder.Append('\\')
            }
            builder.Append(c)
        }
        return builder.ToString()
    }

    /// Spells the full name of a top-level type as reflection spells it.
    /// @param namespaceName The metadata namespace, empty for the global namespace.
    /// @param typeName The metadata type name.
    /// @returns The escaped full name.
    func QualifyEscaped(namespaceName string, typeName string) string {
        return if namespaceName.Length == 0 {
            Escape(typeName)
        } else {
            Escape(namespaceName) + "." + Escape(typeName)
        }
    }

    /// The depth at which a chain of enclosing type references is malformed.
    /// The set and the comparison both stop there, so a cyclic scope cannot overflow the stack.
    internal let MaximumReferenceNesting int32 = 64

    /// Tells whether the chain of enclosing type references above a row is malformed.
    /// A chain with more than (cref:MaximumReferenceNesting) enclosing links, or a cycle, is malformed.
    /// The set and the comparison both ask this one question, so they cut the chain at the same row.
    /// @param reader The metadata reader.
    /// @param handle The type reference row.
    func IsEnclosingChainTooDeep(reader MetadataReader, handle TypeReferenceHandle) bool {
        var current = handle
        for var links = 0; links <= MaximumReferenceNesting; links++ {
            let enclosing = reader.GetTypeReference(current).ResolutionScope
            if enclosing.Kind != HandleKind.TypeReference {
                return false
            }
            current = cast[TypeReferenceHandle](enclosing)
        }
        return true
    }

    /// Spells one row of the type reference table as reflection spells it.
    /// A top-level reference gives the namespace-qualified full name.
    /// A nested reference (its scope is a type reference) gives the escaped name alone.
    /// @param reader The metadata reader.
    /// @param reference The type reference row.
    /// @returns The spelling. The caller joins the enclosing names with `+`.
    func SpellReferenceSegment(reader MetadataReader, reference TypeReference) string {
        let name = reader.GetString(reference.Name)
        return if reference.ResolutionScope.Kind == HandleKind.TypeReference {
            Escape(name)
        } else {
            QualifyEscaped(reader.GetString(reference.Namespace), name)
        }
    }

    /// Finds the `+` that separates a nested name from its enclosing type.
    /// A `+` after an odd number of backslashes is part of a name and does not count.
    /// @param fullName A full name in the spelling of reflection.
    /// @returns The index of the last separator, or -1 when the name is not nested.
    func NestingSeparatorIndex(fullName string) int32 {
        for var i = fullName.Length - 1; i > 0; i-- {
            if fullName[i] != '+' {
                continue
            }
            var backslashes = 0
            for var j = i - 1; j >= 0 && fullName[j] == '\\'; j-- {
                backslashes++
            }
            if backslashes % 2 == 0 {
                return i
            }
        }
        return -1
    }

    // Reads all names. With spellEscaped set, every name is spelled and the result is always true.
    // Otherwise the result is false for a name that reflection escapes.
    private func ReadCore(
        reader MetadataReader,
        defined List[string],
        forwarded List[KeyValuePair[string, string]],
        publicNested Dictionary[string, List[string]],
        definedHandles List[TypeDefinitionHandle]?,
        spellEscaped bool
    ) bool {
        let typeDefCount = reader.GetTableRowCount(TableIndex.TypeDef)
        if typeDefCount > 1 {
            let expected = typeDefCount - 1
            if defined.Capacity < defined.Count + expected {
                defined.Capacity = defined.Count + expected
            }
            if definedHandles != nil && definedHandles.Capacity < definedHandles.Count + expected {
                definedHandles.Capacity = definedHandles.Count + expected
            }
        }
        let exportedCount = reader.GetTableRowCount(TableIndex.ExportedType)
        if exportedCount > 0 && forwarded.Capacity < forwarded.Count + exportedCount {
            forwarded.Capacity = forwarded.Count + exportedCount
        }
        let spelledByRow = [typeDefCount + 1]string?
        var chain List[(Handle TypeDefinitionHandle, Name string)]? = nil
        var visiting HashSet[TypeDefinitionHandle]? = nil
        var lastNsHandle = default(StringHandle)
        var lastNsSpelled = string.Empty
        for handle in reader.TypeDefinitions {
            // Row 1 is the `<Module>` pseudo-type that holds global members;
            // reflection does not list it.
            let row = MetadataTokens.GetRowNumber(handle)
            if row == 1 {
                continue
            }
            let definition = reader.GetTypeDefinition(handle)
            let declaring = definition.GetDeclaringType()
            var name = spelledByRow[row]
            if name == nil {
                if declaring.IsNil {
                    let typeName = Identifier(reader.GetString(definition.Name), spellEscaped)
                    if typeName == nil {
                        return false
                    }
                    let nsHandle = definition.Namespace
                    if nsHandle.IsNil {
                        name = typeName
                    } else {
                        var spelledNs string?
                        if nsHandle == lastNsHandle {
                            spelledNs = lastNsSpelled
                        } else {
                            spelledNs = Identifier(reader.GetString(nsHandle), spellEscaped)
                            if spelledNs == nil {
                                return false
                            }
                            lastNsHandle = nsHandle
                            lastNsSpelled = spelledNs
                        }
                        name = if spelledNs.Length == 0 {
                            typeName
                        } else {
                            spelledNs + "." + typeName
                        }
                    }
                    spelledByRow[row] = name
                } else {
                    let parentRow = MetadataTokens.GetRowNumber(declaring)
                    if parentRow > 0 && parentRow < spelledByRow.Length && spelledByRow[parentRow] is {} parentName {
                        let typeName = Identifier(reader.GetString(definition.Name), spellEscaped)
                        if typeName == nil {
                            return false
                        }
                        name = parentName + "+" + typeName
                        spelledByRow[row] = name
                    } else {
                        name = SpellDefinition(reader, handle, spellEscaped, spelledByRow, &chain, &visiting)
                        if name == nil {
                            return false
                        }
                    }
                }
            }
            defined.Add(name)
            definedHandles?.Add(handle)
            let visibility = definition.Attributes & TypeAttributes.VisibilityMask
            if !declaring.IsNil && visibility == TypeAttributes.NestedPublic {
                // The enclosing name is spelled again: a '+' inside an escaped name is not a separator.
                let parentRow = MetadataTokens.GetRowNumber(declaring)
                let outer = if parentRow > 0 &&
                    parentRow < spelledByRow.Length &&
                    spelledByRow[parentRow] is {} cachedOuter {
                    cachedOuter
                } else {
                    SpellDefinition(reader, declaring, spellEscaped, spelledByRow, &chain, &visiting)
                }
                if outer == nil {
                    return false
                }
                if !publicNested.TryGetValue(outer, out var children) {
                    children = List[string]()
                    publicNested[outer] = children
                }
                children.Add(name)
            }
        }
        var lastExportNsHandle = default(StringHandle)
        var lastExportNsSpelled = string.Empty
        var lastTargetRef = default(AssemblyReferenceHandle)
        var lastTargetName = string.Empty
        for handle in reader.ExportedTypes {
            let exported = reader.GetExportedType(handle)
            let implementation = exported.Implementation
            if implementation.Kind != HandleKind.AssemblyReference {
                continue
            }
            let targetRef = cast[AssemblyReferenceHandle](implementation)
            var target string
            if targetRef == lastTargetRef {
                target = lastTargetName
            } else {
                target = reader.GetString(reader.GetAssemblyReference(targetRef).Name)
                lastTargetRef = targetRef
                lastTargetName = target
            }
            let typeName = Identifier(reader.GetString(exported.Name), spellEscaped)
            if typeName == nil {
                return false
            }
            let nsHandle = exported.Namespace
            var fullName string
            if nsHandle.IsNil {
                fullName = typeName
            } else {
                var spelledNs string?
                if nsHandle == lastExportNsHandle {
                    spelledNs = lastExportNsSpelled
                } else {
                    spelledNs = Identifier(reader.GetString(nsHandle), spellEscaped)
                    if spelledNs == nil {
                        return false
                    }
                    lastExportNsHandle = nsHandle
                    lastExportNsSpelled = spelledNs
                }
                fullName = if spelledNs.Length == 0 {
                    typeName
                } else {
                    spelledNs + "." + typeName
                }
            }
            forwarded.Add(KeyValuePair[string, string](fullName, target))
        }
        return true
    }

    // Returns the reflection spelling of a type definition, or null when a name
    // needs escaping and the caller does not spell escaped names.
    // Iterative + memoized so deep or cyclic NestedClass chains cannot overflow the stack.
    private func SpellDefinition(
        reader MetadataReader,
        handle TypeDefinitionHandle,
        spellEscaped bool,
        spelledByRow []string?,
        ref chain List[(Handle TypeDefinitionHandle, Name string)]?,
        ref visiting HashSet[TypeDefinitionHandle]?
    ) string? {
        let row = MetadataTokens.GetRowNumber(handle)
        if row > 0 && row < spelledByRow.Length && spelledByRow[row] is {} cached {
            return cached
        }
        let chainList = chain ?? List[(Handle TypeDefinitionHandle, Name string)]()
        chain = chainList
        chainList.Clear()
        let visitingSet = visiting ?? HashSet[TypeDefinitionHandle]()
        visiting = visitingSet
        visitingSet.Clear()
        var current = handle
        var prefix string? = nil
        while true {
            let currentRow = MetadataTokens.GetRowNumber(current)
            if currentRow > 0 && currentRow < spelledByRow.Length && spelledByRow[currentRow] is {} existing {
                prefix = existing
                break
            }
            if !visitingSet.Add(current) {
                throw BadImageFormatException("Cyclic nested type definition.")
            }
            let definition = reader.GetTypeDefinition(current)
            let typeName = Identifier(reader.GetString(definition.Name), spellEscaped)
            if typeName == nil {
                return nil
            }
            let declaring = definition.GetDeclaringType()
            if declaring.IsNil {
                prefix = Qualify(reader.GetString(definition.Namespace), typeName, spellEscaped)
                if prefix == nil {
                    return nil
                }
                if currentRow > 0 && currentRow < spelledByRow.Length {
                    spelledByRow[currentRow] = prefix
                }
                break
            }
            chainList.Add((current, typeName))
            current = declaring
        }
        var spelled = prefix ?? string.Empty
        for var i = chainList.Count - 1; i >= 0; i-- {
            spelled = spelled + "+" + chainList[i].Name
            let itemRow = MetadataTokens.GetRowNumber(chainList[i].Handle)
            if itemRow > 0 && itemRow < spelledByRow.Length {
                spelledByRow[itemRow] = spelled
            }
        }
        return spelled
    }

    // Takes the already spelled type name.
    private func Qualify(namespaceName string, typeName string, spellEscaped bool) string? {
        let spelledNamespace = Identifier(namespaceName, spellEscaped)
        if spelledNamespace == nil {
            return nil
        }
        return if spelledNamespace.Length == 0 {
            typeName
        } else {
            spelledNamespace + "." + typeName
        }
    }

    private func Identifier(name string, spellEscaped bool) string? {
        if spellEscaped {
            return Escape(name)
        }
        return if NeedsEscaping(name) {
            nil
        } else {
            name
        }
    }

    private func NeedsEscaping(name string) bool -> name.AsSpan().IndexOfAny(SpecialNameCharacters) >= 0
}
