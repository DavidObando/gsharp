// <copyright file="IlVerifyUnmanagedConstraintRule.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Tests

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Text.RegularExpressions

/// Recognizes one known `dotnet-ilverify` 11.0.0 false positive (#6345):
/// `EcmaSignatureParser.ParseTypeSpec` validates the first signature byte
/// before stripping custom modifiers, so it throws `BadTypeSpec` on the
/// standard `where T : unmanaged` `GenericParamConstraint` `TypeSpec`
/// (`modreq(System.Runtime.InteropServices.UnmanagedType) System.ValueType`).
///
/// The rule is fail-closed. It accepts a `BadTypeSpec` line only when the
/// reported `[Module]0x1B...` token resolves unambiguously in the assembly or
/// its references, decodes to the exact `modreq(UnmanagedType) ValueType`
/// signature, appears in `GenericParamConstraint`, and is not referenced by
/// any other metadata table or IL instruction. Callers then run a shadow
/// verification pass that replaces only those `GenericParamConstraint` cells
/// with `System.ValueType` so ILVerify checks every instruction in the aborted
/// method body.
internal class IlVerifyUnmanagedConstraintRule {
    private let assemblyPathByModule Dictionary[string, string]
    private let inspectedByModule Dictionary[string, Dictionary[int32, EntityHandle]]
    private let matchedTokensByPath Dictionary[string, Dictionary[int32, EntityHandle]]
    private let matchedPathsOrder List[string]
    private let matchedModuleNames List[string]
    private let matchedModuleNameSet HashSet[string]

    private init(assemblyPathByModule Dictionary[string, string]) {
        this.assemblyPathByModule = assemblyPathByModule
        this.inspectedByModule = Dictionary[string, Dictionary[int32, EntityHandle]](StringComparer.Ordinal)
        this.matchedTokensByPath = Dictionary[string, Dictionary[int32, EntityHandle]](StringComparer.OrdinalIgnoreCase)
        this.matchedPathsOrder = List[string]()
        this.matchedModuleNames = List[string]()
        this.matchedModuleNameSet = HashSet[string](StringComparer.Ordinal)
    }

    internal prop MatchedModuleNames IReadOnlyList[string] -> this.matchedModuleNames

    /// Returns whether [`errorLine`](paramref) matches the `ilverify 11.0.0`
    /// `unmanaged` constraint `BadTypeSpec` false positive.
    func Matches(errorCode string?, errorLine string?) bool {
        if this.assemblyPathByModule.Count == 0 ||
            (errorCode != nil && !string.Equals(errorCode, BadTypeSpecCode, StringComparison.Ordinal)) ||
            !TryParse(errorLine, out var moduleName, out var token) {
            return false
        }
        if !this.assemblyPathByModule.TryGetValue(moduleName, out var assemblyPath) {
            return false
        }
        if !this.inspectedByModule.TryGetValue(moduleName, out var tokens) {
            tokens = InspectAssembly(assemblyPath)
            this.inspectedByModule[moduleName] = tokens
        }
        if !tokens.ContainsKey(token) {
            return false
        }
        if !this.matchedTokensByPath.TryGetValue(assemblyPath, out var matchedTokens) {
            // Queue every validated unmanaged-constraint TypeSpec in this module:
            // callers exclude the whole module on the shadow pass, so leaving a
            // second eligible row unpatched would fail valid chained calls.
            matchedTokens = Dictionary[int32, EntityHandle](tokens)
            this.matchedTokensByPath[assemblyPath] = matchedTokens
            this.matchedPathsOrder.Add(assemblyPath)
        }
        if this.matchedModuleNameSet.Add(moduleName) {
            this.matchedModuleNames.Add(moduleName)
        }
        return true
    }

    /// Writes shadow copies of all assemblies that matched a `BadTypeSpec` line,
    /// patching only those `GenericParamConstraint` table cells in-place to
    /// `System.ValueType` while leaving all `TypeSpec` blobs and IL instructions
    /// unchanged.
    internal func TryWritePatchedAssemblies(
        assemblyPath string,
        references IReadOnlyList[string]?,
        shadowDir string,
        out shadowAssemblyPath string,
        out shadowReferences IReadOnlyList[string]
    ) bool {
        shadowAssemblyPath = assemblyPath
        shadowReferences = references ?? Array.Empty[string]()
        if this.matchedPathsOrder.Count == 0 {
            return false
        }
        let patchedByPath = Dictionary[string, string](StringComparer.OrdinalIgnoreCase)
        let usedFileNames = HashSet[string](StringComparer.OrdinalIgnoreCase)
        var patchedAny = false
        for fullPath in this.matchedPathsOrder {
            let tokens = this.matchedTokensByPath[fullPath]
            if tokens.Count == 0 {
                continue
            }
            let fileName = Path.GetFileName(fullPath)
            let destPath = if usedFileNames.Add(fileName) {
                Path.Combine(shadowDir, fileName)
            } else {
                Path.Combine(shadowDir, "ref_" + patchedByPath.Count.ToString(CultureInfo.InvariantCulture), fileName)
            }
            if !TryWritePatchedAssembly(fullPath, destPath, tokens) {
                return false
            }
            patchedByPath[fullPath] = destPath
            patchedAny = true
        }
        if !patchedAny {
            return false
        }
        let fullPrimary = Path.GetFullPath(assemblyPath)
        if patchedByPath.TryGetValue(fullPrimary, out var mappedPrimary) {
            shadowAssemblyPath = mappedPrimary
        }
        if references != nil {
            let mappedRefs = List[string](references.Count)
            for reference in references {
                let fullRef = Path.GetFullPath(reference)
                if patchedByPath.TryGetValue(fullRef, out var mappedRef) {
                    mappedRefs.Add(mappedRef)
                } else {
                    mappedRefs.Add(reference)
                }
            }
            shadowReferences = mappedRefs
        }
        return true
    }

    shared {
        private const BadTypeSpecCode string = "BadTypeSpec"

        // [IL]: Error [BadTypeSpec]: [<asm> : <Type>::<Method>(<sig>)][offset 0x00000000] The TypeSpec signature encoding is invalid. ([<Module>]0x1B000005)
        private let ErrorLine Regex = Regex(
            "^\\[IL\\]:\\s*Error\\s*\\[BadTypeSpec\\]:\\s*\\[.*?\\]\\s*\\[offset 0x00000000\\]\\s*" +
                "The TypeSpec signature encoding is invalid\\.\\s*\\(\\[(?<module>[^\\]]+)\\]0x(?<token>[0-9A-Fa-f]{8})\\)$",
            RegexOptions.CultureInvariant
        )

        /// Indexes [`assemblyPath`](paramref) and [`references`](paramref) by
        /// unambiguous assembly/module name for lazy `unmanaged` constraint
        /// `TypeSpec` inspection.
        func Load(
            assemblyPath string?,
            references IReadOnlyList[string]? = nil,
            excludedModules HashSet[string]? = nil
        ) IlVerifyUnmanagedConstraintRule {
            let candidates = List[string]()
            let seenPaths = HashSet[string](StringComparer.OrdinalIgnoreCase)
            if !string.IsNullOrEmpty(assemblyPath) && File.Exists(assemblyPath) {
                let full = Path.GetFullPath(assemblyPath)
                if seenPaths.Add(full) {
                    candidates.Add(full)
                }
            }
            if references != nil {
                for reference in references {
                    if string.IsNullOrEmpty(reference) || !File.Exists(reference) {
                        continue
                    }
                    let full = Path.GetFullPath(reference)
                    if seenPaths.Add(full) {
                        candidates.Add(full)
                    }
                }
            }
            let byModule = Dictionary[string, string](StringComparer.Ordinal)
            let ambiguous = HashSet[string](StringComparer.Ordinal)
            for path in candidates {
                if TryReadModuleName(path, out var moduleName) {
                    if (excludedModules != nil && excludedModules.Contains(moduleName)) || ambiguous.Contains(
                        moduleName
                    ) {
                        continue
                    }
                    if byModule.ContainsKey(moduleName) {
                        byModule.Remove(moduleName)
                        ambiguous.Add(moduleName)
                    } else {
                        byModule[moduleName] = path
                    }
                }
            }
            return IlVerifyUnmanagedConstraintRule(byModule)
        }

        private func TryReadModuleName(path string, out moduleName string) bool {
            moduleName = string.Empty
            try {
                using let stream = File.OpenRead(path)
                using let pe = PEReader(stream)
                if !pe.HasMetadata {
                    return false
                }
                let md = pe.GetMetadataReader()
                moduleName = if md.IsAssembly {
                    md.GetString(md.GetAssemblyDefinition().Name)
                } else {
                    md.GetString(md.GetModuleDefinition().Name)
                }
                return !string.IsNullOrEmpty(moduleName)
            } catch (BadImageFormatException) {
                return false
            } catch (IOException) {
                return false
            } catch (UnauthorizedAccessException) {
                return false
            }
        }

        internal func TryParse(errorLine string?, out moduleName string, out token int32) bool {
            moduleName = string.Empty
            token = 0
            if string.IsNullOrEmpty(errorLine) {
                return false
            }
            let match = ErrorLine.Match(errorLine)
            if !match.Success {
                return false
            }
            if !int32.TryParse(
                match.Groups["token"].Value,
                NumberStyles.HexNumber,
                CultureInfo.InvariantCulture,
                out var parsedToken
            ) {
                return false
            }
            if (uint32(parsedToken) & uint32(0xFF000000)) != uint32(0x1B000000) || (parsedToken & 0x00FFFFFF) == 0 {
                return false
            }
            moduleName = match.Groups["module"].Value
            token = parsedToken
            return true
        }

        private func InspectAssembly(path string) Dictionary[int32, EntityHandle] {
            let unmanagedTokens = Dictionary[int32, EntityHandle]()
            try {
                using let stream = File.OpenRead(path)
                using let pe = PEReader(stream)
                if !pe.HasMetadata {
                    return unmanagedTokens
                }
                let md = pe.GetMetadataReader()
                let typeSpecCount = md.GetTableRowCount(TableIndex.TypeSpec)
                let gpcCount = md.GetTableRowCount(TableIndex.GenericParamConstraint)
                if typeSpecCount == 0 || gpcCount == 0 {
                    return unmanagedTokens
                }
                let candidates = Dictionary[int32, EntityHandle]()
                for var i = 1; i <= typeSpecCount; i++ {
                    let handle = MetadataTokens.TypeSpecificationHandle(i)
                    let spec = md.GetTypeSpecification(handle)
                    if TryDecodeUnmanagedConstraintTypeSpec(md, spec.Signature, out var valueTypeHandle) {
                        candidates[MetadataTokens.GetToken(handle)] = valueTypeHandle
                    }
                }
                if candidates.Count == 0 {
                    return unmanagedTokens
                }
                let referencedByConstraint = HashSet[int32]()
                for var i = 1; i <= gpcCount; i++ {
                    let gpc = md.GetGenericParameterConstraint(MetadataTokens.GenericParameterConstraintHandle(i))
                    let tok = MetadataTokens.GetToken(gpc.Type)
                    if candidates.ContainsKey(tok) {
                        referencedByConstraint.Add(tok)
                    }
                }
                if referencedByConstraint.Count == 0 {
                    return unmanagedTokens
                }
                // Reject any candidate token referenced outside GenericParamConstraint.
                let forbidden = HashSet[int32]()
                for handle in md.TypeDefinitions {
                    let td = md.GetTypeDefinition(handle)
                    if !td.BaseType.IsNil {
                        let tok = MetadataTokens.GetToken(td.BaseType)
                        if referencedByConstraint.Contains(tok) {
                            forbidden.Add(tok)
                        }
                    }
                    for ifaceHandle in td.GetInterfaceImplementations() {
                        let iface = md.GetInterfaceImplementation(ifaceHandle)
                        let tok = MetadataTokens.GetToken(iface.Interface)
                        if referencedByConstraint.Contains(tok) {
                            forbidden.Add(tok)
                        }
                    }
                }
                for handle in md.MemberReferences {
                    let mr = md.GetMemberReference(handle)
                    let tok = MetadataTokens.GetToken(mr.Parent)
                    if referencedByConstraint.Contains(tok) {
                        forbidden.Add(tok)
                    }
                }
                for handle in md.EventDefinitions {
                    let ev = md.GetEventDefinition(handle)
                    if !ev.Type.IsNil {
                        let tok = MetadataTokens.GetToken(ev.Type)
                        if referencedByConstraint.Contains(tok) {
                            forbidden.Add(tok)
                        }
                    }
                }
                for handle in md.MethodDefinitions {
                    let method = md.GetMethodDefinition(handle)
                    if method.RelativeVirtualAddress == 0 {
                        continue
                    }
                    let body = pe.GetMethodBody(method.RelativeVirtualAddress)
                    for region in body.ExceptionRegions {
                        if !region.CatchType.IsNil {
                            let tok = MetadataTokens.GetToken(region.CatchType)
                            if referencedByConstraint.Contains(tok) {
                                forbidden.Add(tok)
                            }
                        }
                    }
                    let il = body.GetILBytes() ?? Array.Empty[uint8]()
                    var pc = 0
                    while pc < il.Length {
                        let decoded = IlVerifyFilterInFinallyRule.DecodeInstruction(il, pc, il.Length)
                        if !decoded.Decoded {
                            // Undecodable IL: fail closed for all candidates in this assembly.
                            return unmanagedTokens
                        }
                        if decoded.MetadataToken is int32 ilTok && referencedByConstraint.Contains(ilTok) {
                            forbidden.Add(ilTok)
                        }
                        pc = decoded.NextOffset
                    }
                }
                for pair in candidates {
                    if referencedByConstraint.Contains(pair.Key) && !forbidden.Contains(pair.Key) {
                        unmanagedTokens[pair.Key] = pair.Value
                    }
                }
                return unmanagedTokens
            } catch (BadImageFormatException) {
                return unmanagedTokens
            } catch (IOException) {
                return unmanagedTokens
            } catch (UnauthorizedAccessException) {
                return unmanagedTokens
            }
        }

        private func TryDecodeUnmanagedConstraintTypeSpec(
            md MetadataReader,
            signatureHandle BlobHandle,
            out valueTypeHandle EntityHandle
        ) bool {
            valueTypeHandle = default(EntityHandle)
            var blob = md.GetBlobReader(signatureHandle)
            if blob.RemainingBytes < 4 {
                return false
            }
            if blob.ReadSignatureTypeCode() != SignatureTypeCode.RequiredModifier {
                return false
            }
            let modifierHandle = blob.ReadTypeHandle()
            if !IsNamedType(md, modifierHandle, "System.Runtime.InteropServices", "UnmanagedType") {
                return false
            }
            if blob.RemainingBytes < 2 || blob.ReadByte() != uint8(SignatureTypeKind.Class) {
                return false
            }
            let targetHandle = blob.ReadTypeHandle()
            if !IsNamedType(md, targetHandle, "System", "ValueType") {
                return false
            }
            if blob.RemainingBytes != 0 {
                return false
            }
            valueTypeHandle = targetHandle
            return true
        }

        private func IsNamedType(
            md MetadataReader,
            handle EntityHandle,
            expectedNamespace string,
            expectedName string
        ) bool {
            if handle.Kind == HandleKind.TypeReference {
                let tr = md.GetTypeReference(TypeReferenceHandle(handle))
                return string.Equals(md.GetString(tr.Namespace), expectedNamespace, StringComparison.Ordinal) &&
                    string.Equals(md.GetString(tr.Name), expectedName, StringComparison.Ordinal)
            }
            if handle.Kind == HandleKind.TypeDefinition {
                let td = md.GetTypeDefinition(TypeDefinitionHandle(handle))
                return string.Equals(md.GetString(td.Namespace), expectedNamespace, StringComparison.Ordinal) &&
                    string.Equals(md.GetString(td.Name), expectedName, StringComparison.Ordinal)
            }
            return false
        }

        private func TryWritePatchedAssembly(
            sourcePath string,
            destPath string,
            unmanagedTokens Dictionary[int32, EntityHandle]
        ) bool {
            try {
                let bytes = File.ReadAllBytes(sourcePath)
                if !TryPatchAssemblyBytes(bytes, unmanagedTokens, out var patched) {
                    return false
                }
                let dir = Path.GetDirectoryName(destPath)
                if !string.IsNullOrEmpty(dir) {
                    Directory.CreateDirectory(dir)
                }
                File.WriteAllBytes(destPath, patched)
                return true
            } catch (BadImageFormatException) {
                return false
            } catch (IOException) {
                return false
            } catch (UnauthorizedAccessException) {
                return false
            }
        }

        internal func TryPatchAssemblyBytes(
            bytes []uint8,
            unmanagedTokens Dictionary[int32, EntityHandle],
            out patched []uint8
        ) bool {
            patched = cast[[]uint8](bytes.Clone())
            using let pe = PEReader(MemoryStream(bytes, writable: false))
            if !pe.HasMetadata {
                return false
            }
            let md = pe.GetMetadataReader()
            let gpcCount = md.GetTableRowCount(TableIndex.GenericParamConstraint)
            if gpcCount == 0 {
                return false
            }
            let tableOffset = md.GetTableMetadataOffset(TableIndex.GenericParamConstraint)
            let rowSize = md.GetTableRowSize(TableIndex.GenericParamConstraint)
            let ownerSize = if md.GetTableRowCount(TableIndex.GenericParam) < 65536 {
                2
            } else {
                4
            }
            let constraintSize = rowSize - ownerSize
            if constraintSize != 2 && constraintSize != 4 {
                return false
            }
            let metadataStart = pe.PEHeaders.MetadataStartOffset
            var patchedAny = false
            for var i = 1; i <= gpcCount; i++ {
                let gpc = md.GetGenericParameterConstraint(MetadataTokens.GenericParameterConstraintHandle(i))
                let oldTok = MetadataTokens.GetToken(gpc.Type)
                if !unmanagedTokens.TryGetValue(oldTok, out var valueTypeHandle) {
                    continue
                }
                let expectedOldCoded = CodedIndex.TypeDefOrRefOrSpec(gpc.Type)
                let newCoded = CodedIndex.TypeDefOrRefOrSpec(valueTypeHandle)
                if constraintSize == 2 && (expectedOldCoded > 0xFFFF || newCoded > 0xFFFF) {
                    return false
                }
                let cellOffset = metadataStart + tableOffset + (i - 1) * rowSize + ownerSize
                if cellOffset < 0 || cellOffset + constraintSize > patched.Length {
                    return false
                }
                let actualOldCoded = if constraintSize == 2 {
                    int32(BitConverter.ToUInt16(patched, cellOffset))
                } else {
                    BitConverter.ToInt32(patched, cellOffset)
                }
                if actualOldCoded != expectedOldCoded {
                    return false
                }
                if constraintSize == 2 {
                    patched[cellOffset] = uint8(newCoded & 0xFF)
                    patched[cellOffset + 1] = uint8((newCoded >> 8) & 0xFF)
                } else {
                    patched[cellOffset] = uint8(newCoded & 0xFF)
                    patched[cellOffset + 1] = uint8((newCoded >> 8) & 0xFF)
                    patched[cellOffset + 2] = uint8((newCoded >> 16) & 0xFF)
                    patched[cellOffset + 3] = uint8((newCoded >> 24) & 0xFF)
                }
                patchedAny = true
            }
            return patchedAny
        }
    }
}
