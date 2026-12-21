// <copyright file="CrossAssemblyDefinitionResolver.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.LanguageServer

import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.LanguageServer.Protocol
import Range = GSharp.LanguageServer.Protocol.Range
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.RegularExpressions

/// Resolves imported type and member symbols to source (cref:Location)s without reflection
/// (ADR-0209 PR 6b). Implements three tiers of cross-project Go-to-Definition for the language server:
/// 1. <b>Tier 1 — Sibling G# project source walk.</b> When the supplied member belongs to an assembly
/// produced by another `.gsproj` in the workspace, look the matching declaration up in that project's
/// (cref:Compilation) and return the in-source identifier token. This path is preferred because it does
/// not require a portable PDB to exist on disk: a freshly-restored (but not yet built) sibling project
/// still resolves.
/// 2. <b>Tier 2 — Portable-PDB navigation.</b> For everything else (C# / F# / VB siblings, NuGet
/// packages with embedded or sidecar PDBs, or G# siblings whose Tier 1 lookup did not match) delegate
/// to (cref:PdbSourceLocator), which reads sequence points to recover the original source file and
/// line.
/// 3. <b>Tier 3 — Source-text search.</b> Scans sibling project sources under the workspace when
/// PDB sequence points are unavailable (for example, interfaces or stripped reference assemblies).
internal shared class CrossAssemblyDefinitionResolver {
    /// Resolves an imported type symbol (class, struct, enum, interface, delegate) to its source location.
    /// @param workspace The owning workspace; may be `null` in scenarios without project discovery.
    /// @param type The imported type symbol to navigate to.
    /// @param location The resolved source location on success.
    /// @returns True when a location was resolved.
    func TryResolveType(workspace WorkspaceState?, type Symbol?, out location Location?) bool {
        location = nil
        if !ImportedSymbolQueries.TryGetTypeMetadata(type, out var metadata) {
            return false
        }
        return TryResolveTypeMetadata(workspace, metadata, out location)
    }

    /// Resolves an imported member symbol (method, property, field, event) to its source location.
    /// @param workspace The owning workspace.
    /// @param member The imported member symbol to navigate to.
    /// @param location The resolved source location on success.
    /// @returns True when a location was resolved.
    func TryResolveMember(workspace WorkspaceState?, member Symbol?, out location Location?) bool {
        location = nil
        if !ImportedSymbolQueries.TryGetMemberMetadata(member, out var metadata) {
            return false
        }
        return TryResolveMemberMetadata(workspace, metadata, out location)
    }

    internal func TryResolveTypeMetadata(
        workspace WorkspaceState?,
        type ImportedTypeMetadata?,
        out location Location?
    ) bool {
        location = nil
        if type == nil || type.AssemblyPath is not{} assemblyPath || assemblyPath.Length == 0 {
            return false
        }
        if workspace != nil && workspace.TryGetProjectByOutputAssembly(assemblyPath, out var siblingProject) &&
            TryResolveTypeInSiblingProject(siblingProject, type.MetadataFullName, out location) {
            return true
        }
        // Tier 3 — source-text search. Preferred over the PDB for workspace-local assemblies
        // because it lands on the actual type-declaration identifier; the PDB only knows method
        // sequence points, so it lands on the first executable line (e.g. inside a constructor)
        // and can't locate types with no method bodies (interfaces). Only does real work for
        // assemblies built from a project under the workspace; everything else falls through.
        if TryResolveTypeBySourceSearch(assemblyPath, type.SimpleName, out location) {
            return true
        }
        if type.MetadataToken != 0 && PdbSourceLocator.TryGetTypeSourceLocation(
            assemblyPath,
            type.MetadataToken,
            out var pdbLocation
        ) {
            location = ToLocation(pdbLocation)
            return true
        }
        return false
    }

    internal func TryResolveMemberMetadata(
        workspace WorkspaceState?,
        member ImportedMemberMetadata?,
        out location Location?
    ) bool {
        location = nil
        if member == nil {
            return false
        }
        let declaringType = member.DeclaringType
        if declaringType?.AssemblyPath is not{} assemblyPath || assemblyPath.Length == 0 {
            return false
        }
        if workspace != nil && declaringType != nil && workspace.TryGetProjectByOutputAssembly(
            assemblyPath,
            out var siblingProject
        ) {
            let resolvedSibling = switch member.Kind {
                case ImportedMemberKind.Method: TryResolveMethodInSiblingProject(
                    siblingProject,
                    declaringType.MetadataFullName,
                    member.Name,
                    member.ParameterCount,
                    out location
                )
                case ImportedMemberKind.Property: TryResolvePropertyInSiblingProject(
                    siblingProject,
                    declaringType.MetadataFullName,
                    member.Name,
                    out location
                )
                case ImportedMemberKind.Field: TryResolveFieldInSiblingProject(
                    siblingProject,
                    declaringType.MetadataFullName,
                    member.Name,
                    out location
                )
                case ImportedMemberKind.Event: TryResolveEventInSiblingProject(
                    siblingProject,
                    declaringType.MetadataFullName,
                    member.Name,
                    out location
                )
                default: false
            }
            if resolvedSibling {
                return true
            }
        }
        // Tier 3 — source-text search (preferred over the PDB for workspace-local assemblies; the
        // PDB token from a stripped ref-assembly often doesn't match the runtime PDB).
        if declaringType != nil &&
            TryResolveMemberBySourceSearch(assemblyPath, declaringType.SimpleName, member.Name, out location) {
            return true
        }
        let pdbMethodToken int32? = switch member.Kind {
            case ImportedMemberKind.Method: if member.MetadataToken != 0 {
                member.MetadataToken
            } else {
                nil
            }
            case ImportedMemberKind.Property or ImportedMemberKind.Event: member.AccessorMetadataToken
            default: default(int32?)
        }
        if pdbMethodToken is {} token && PdbSourceLocator.TryGetMethodSourceLocation(
            assemblyPath,
            token,
            out var pdbLocation
        ) {
            location = ToLocation(pdbLocation)
            return true
        }
        // Fall back to the declaring type's source line — at least gets the user into the right file.
        return declaringType != nil && TryResolveTypeMetadata(workspace, declaringType, out location)
    }

    internal func TryResolveTypeBySourceSearch(assemblyPath string, type Symbol, out location Location?) bool {
        location = nil
        if !ImportedSymbolQueries.TryGetTypeMetadata(type, out var metadata) {
            return false
        }
        return TryResolveTypeBySourceSearch(assemblyPath, metadata.SimpleName, out location)
    }

    internal func TryResolveTypeBySourceSearch(
        assemblyPath string,
        typeSimpleName string,
        out location Location?
    ) bool {
        location = nil
        let projectDirectory string? = DeriveProjectDirectory(assemblyPath)
        if projectDirectory == nil || !Directory.Exists(projectDirectory) {
            return false
        }
        var simpleName = typeSimpleName
        let backtick = simpleName.IndexOf('`')
        if backtick > 0 {
            simpleName = simpleName.Substring(0, backtick)
        }
        if string.IsNullOrEmpty(simpleName) {
            return false
        }
        // Match a C#/G# type declaration: a type keyword, optional modifiers/`record struct`,
        // then the simple name as a whole word, all before any `{`, `:`, `(`, or end of line.
        let pattern = "\\b(?:interface|class|struct|enum|record)\\b[^\\r\\n{:(]*?\\b" + Regex.Escape(simpleName) + "\\b"
        let regex = Regex(pattern)
        for sourceFile in EnumerateProjectSources(projectDirectory) {
            var text string
            try {
                text = File.ReadAllText(sourceFile)
            } catch (IOException) {
                continue
            }
            let match = regex.Match(text)
            if !match.Success {
                continue
            }
            // Point at the type name itself, not the leading keyword.
            var nameIndex = text.IndexOf(simpleName, match.Index, StringComparison.Ordinal)
            if nameIndex < 0 {
                nameIndex = match.Index
            }
            let (line, character) = OffsetToLineColumn(text, nameIndex)
            location = Location{
                Uri: DocumentUri.FromFileSystemPath(sourceFile),
                Range: Range(Position(line, character), Position(line, character + simpleName.Length))
            }
            return true
        }
        return false
    }

    internal func TryResolveMemberBySourceSearch(
        assemblyPath string,
        declaringType Symbol?,
        memberName string,
        out location Location?
    ) bool {
        location = nil
        if !ImportedSymbolQueries.TryGetTypeMetadata(declaringType, out var metadata) {
            return false
        }
        return TryResolveMemberBySourceSearch(assemblyPath, metadata.SimpleName, memberName, out location)
    }

    // Tier-3 member navigation: scans the declaring type's source file(s) (under the workspace)
    // for a member declaration of memberName. Distinguishes a declaration from a call/usage by
    // requiring the member name to be preceded, on the same line, by a return/field type (and
    // optional modifiers) and followed by `(`, `{`, `=`, or `;`. Best-effort: returns the first
    // plausible declaration found.
    internal func TryResolveMemberBySourceSearch(
        assemblyPath string,
        declaringTypeSimpleName string?,
        memberName string,
        out location Location?
    ) bool {
        location = nil
        if string.IsNullOrEmpty(declaringTypeSimpleName) || string.IsNullOrEmpty(memberName) {
            return false
        }
        let projectDirectory string? = DeriveProjectDirectory(assemblyPath)
        if projectDirectory == nil || !Directory.Exists(projectDirectory) {
            return false
        }
        var typeName = declaringTypeSimpleName
        let backtick = typeName.IndexOf('`')
        if backtick > 0 {
            typeName = typeName.Substring(0, backtick)
        }
        let typeRegex = Regex(
            "\\b(?:interface|class|struct|enum|record)\\b[^\\r\\n{:(]*?\\b" + Regex.Escape(typeName) + "\\b"
        )
        // A member declaration line: leading indentation, optional attributes, optional modifiers,
        // a return/field type token, then the member name, then `(` (method), `<` (generic method),
        // `{` (property), `=` (expression body / field init), or `;` (field / abstract member).
        let memberRegex = Regex(
            "(?m)^[ \\t]*(?:\\[[^\\]]*\\][ \\t]*)*(?:[\\w.<>\\[\\],?]+[ \\t]+)+" + Regex.Escape(memberName) +
                "[ \\t]*(?:<[^>]*>)?[ \\t]*[({=;]"
        )
        for sourceFile in EnumerateProjectSources(projectDirectory) {
            var text string
            try {
                text = File.ReadAllText(sourceFile)
            } catch (IOException) {
                continue
            }
            // Only search files that declare the owning type (handles partial types across files
            // and avoids matching a same-named member on an unrelated type).
            if !typeRegex.IsMatch(text) {
                continue
            }
            let match = memberRegex.Match(text)
            if !match.Success {
                continue
            }
            var nameIndex = text.IndexOf(memberName, match.Index, StringComparison.Ordinal)
            if nameIndex < 0 {
                nameIndex = match.Index
            }
            let (line, character) = OffsetToLineColumn(text, nameIndex)
            location = Location{
                Uri: DocumentUri.FromFileSystemPath(sourceFile),
                Range: Range(Position(line, character), Position(line, character + memberName.Length))
            }
            return true
        }
        return false
    }

    /// Derives the owning project directory from a built assembly path by trimming everything
    /// at and below the MSBuild `obj` (or `bin`) output folder, e.g.
    /// `/repo/src/Lib/obj/Debug/net10.0/ref/Lib.dll` → `/repo/src/Lib`.
    private func DeriveProjectDirectory(assemblyPath string) string? {
        var directory = Path.GetDirectoryName(assemblyPath)
        while !string.IsNullOrEmpty(directory) {
            let leaf = Path.GetFileName(directory)
            let parent = Path.GetDirectoryName(directory)
            if string.Equals(leaf, "obj", StringComparison.OrdinalIgnoreCase) || string.Equals(
                leaf,
                "bin",
                StringComparison.OrdinalIgnoreCase
            ) {
                return parent
            }
            directory = parent
        }
        return nil
    }

    private func EnumerateProjectSources(projectDirectory string) sequence[string] {
        var files IEnumerable[string]
        try {
            files = Directory
                .EnumerateFiles(projectDirectory, "*.cs", SearchOption.AllDirectories)
                .Concat(Directory.EnumerateFiles(projectDirectory, "*.gs", SearchOption.AllDirectories))
        } catch (IOException) {
            yield break
        } catch (UnauthorizedAccessException) {
            yield break
        }
        for file in files {
            // Skip generated output so a copy in obj/ doesn't shadow the real source.
            if file.Contains(
                "${Path.DirectorySeparatorChar}obj${Path.DirectorySeparatorChar}",
                StringComparison.OrdinalIgnoreCase
            ) ||
                file.Contains(
                    "${Path.DirectorySeparatorChar}bin${Path.DirectorySeparatorChar}",
                    StringComparison.OrdinalIgnoreCase
                ) {
                continue
            }
            yield file
        }
    }

    private func OffsetToLineColumn(text string, offset int32)(Line int32, Character int32) {
        var line = 0
        var lineStart = 0
        for var i = 0; i < offset && i < text.Length; i++ {
            if text[i] == '\n' {
                line++
                lineStart = i + 1
            }
        }
        return (line, offset - lineStart)
    }

    private func TryResolveTypeInSiblingProject(
        siblingProject ProjectState,
        metadataName string,
        out location Location?
    ) bool {
        location = nil
        if siblingProject == nil {
            return false
        }
        using let lease = siblingProject.AcquireCompilation()
        let compilation = lease.Compilation
        if TryFindStructSymbol(compilation, metadataName, out var structSymbol) &&
            structSymbol != nil &&
            structSymbol.Declaration != nil {
            location = ToLocation(structSymbol.Declaration!!.Identifier)
            return location != nil
        }
        if TryFindEnumSymbol(compilation, metadataName, out var enumSymbol) &&
            enumSymbol != nil &&
            enumSymbol.Declaration != nil {
            location = ToLocation(enumSymbol.Declaration.Identifier)
            return location != nil
        }
        if TryFindInterfaceSymbol(compilation, metadataName, out var interfaceSymbol) &&
            interfaceSymbol != nil &&
            interfaceSymbol.Declaration != nil {
            location = ToLocation(interfaceSymbol.Declaration.Identifier)
            return location != nil
        }
        if TryFindDelegateSymbol(compilation, metadataName, out var delegateDeclaration) && delegateDeclaration != nil {
            location = ToLocation(delegateDeclaration.Identifier)
            return location != nil
        }
        return false
    }

    private func TryResolveMethodInSiblingProject(
        siblingProject ProjectState,
        declaringMetadataName string,
        methodName string,
        parameterCount int32,
        out location Location?
    ) bool {
        location = nil
        if siblingProject == nil {
            return false
        }
        using let lease = siblingProject.AcquireCompilation()
        let compilation = lease.Compilation
        if TryFindStructSymbol(compilation, declaringMetadataName, out var structSymbol) && structSymbol != nil {
            let candidates = structSymbol
                .Methods
                .Concat(structSymbol.StaticMethods)
                .Where(
                    (fs FunctionSymbol) -> fs.Declaration != nil && string.Equals(
                        fs.Name,
                        methodName,
                        StringComparison.Ordinal
                    )
                )
                .ToArray()
            let best = SelectMatchingMethod(candidates, parameterCount) ?? candidates.FirstOrDefault()
            if best?.Declaration != nil {
                location = ToLocation(best.Declaration!!.Identifier)
                return location != nil
            }
        }
        if TryFindInterfaceSymbol(compilation, declaringMetadataName, out var interfaceSymbol) &&
            interfaceSymbol != nil {
            let match = interfaceSymbol.Methods.FirstOrDefault(
                (fs FunctionSymbol) -> fs.Declaration != nil && string.Equals(
                    fs.Name,
                    methodName,
                    StringComparison.Ordinal
                )
            )
            if match?.Declaration != nil {
                location = ToLocation(match.Declaration!!.Identifier)
                return location != nil
            }
        }
        return false
    }

    private func TryResolvePropertyInSiblingProject(
        siblingProject ProjectState,
        declaringMetadataName string,
        propertyName string,
        out location Location?
    ) bool {
        location = nil
        if siblingProject == nil {
            return false
        }
        using let lease = siblingProject.AcquireCompilation()
        let compilation = lease.Compilation
        if !TryFindStructSymbol(compilation, declaringMetadataName, out var structSymbol) || structSymbol == nil {
            return false
        }
        let property = structSymbol
            .Properties
            .Concat(structSymbol.StaticProperties)
            .FirstOrDefault(
                (p PropertySymbol) -> p.Declaration != nil && string.Equals(
                    p.Name,
                    propertyName,
                    StringComparison.Ordinal
                )
            )
        if property?.Declaration != nil {
            location = ToLocation(property.Declaration!!.Identifier)
            return location != nil
        }
        return false
    }

    private func TryResolveFieldInSiblingProject(
        siblingProject ProjectState,
        declaringMetadataName string,
        fieldName string,
        out location Location?
    ) bool {
        location = nil
        if siblingProject == nil {
            return false
        }
        using let lease = siblingProject.AcquireCompilation()
        let compilation = lease.Compilation
        if !TryFindStructSymbol(compilation, declaringMetadataName, out var structSymbol) ||
            structSymbol == nil ||
            structSymbol.Declaration == nil {
            return false
        }
        for field in structSymbol.Declaration!!.Fields {
            if string.Equals(field.Identifier.Text, fieldName, StringComparison.Ordinal) {
                location = ToLocation(field.Identifier)
                return location != nil
            }
        }
        return false
    }

    private func TryResolveEventInSiblingProject(
        siblingProject ProjectState,
        declaringMetadataName string,
        eventName string,
        out location Location?
    ) bool {
        location = nil
        if siblingProject == nil {
            return false
        }
        using let lease = siblingProject.AcquireCompilation()
        let compilation = lease.Compilation
        if !TryFindStructSymbol(compilation, declaringMetadataName, out var structSymbol) || structSymbol == nil {
            return false
        }
        let match = structSymbol
            .Events
            .Concat(structSymbol.StaticEvents)
            .FirstOrDefault(
                (e EventSymbol) -> e.Declaration != nil && string.Equals(e.Name, eventName, StringComparison.Ordinal)
            )
        if match?.Declaration != nil {
            location = ToLocation(match.Declaration!!.Identifier)
            return location != nil
        }
        return false
    }

    /// When several G# methods match a CLR method by name (overloads), pick the
    /// one whose parameter arity equals the CLR method's. Best-effort; the
    /// caller will fall back to the first match when nothing better is found.
    private func SelectMatchingMethod(candidates []FunctionSymbol, parameterCount int32) FunctionSymbol? {
        if candidates.Length <= 1 {
            return candidates.FirstOrDefault()
        }
        let arityMatch FunctionSymbol? = candidates.FirstOrDefault(
            (c FunctionSymbol) -> c.Parameters.Length == parameterCount
        )
        return arityMatch ?? candidates.FirstOrDefault()
    }

    private func TryFindStructSymbol(
        compilation Compilation?,
        metadataName string?,
        out structSymbol StructSymbol?
    ) bool {
        structSymbol = nil
        if FindDeclaredType(compilation, metadataName) is StructSymbol found {
            structSymbol = found
            return true
        }
        return false
    }

    private func TryFindEnumSymbol(compilation Compilation?, metadataName string?, out enumSymbol EnumSymbol?) bool {
        enumSymbol = nil
        if FindDeclaredType(compilation, metadataName) is EnumSymbol found {
            enumSymbol = found
            return true
        }
        return false
    }

    private func TryFindInterfaceSymbol(
        compilation Compilation?,
        metadataName string?,
        out interfaceSymbol InterfaceSymbol?
    ) bool {
        interfaceSymbol = nil
        if FindDeclaredType(compilation, metadataName) is InterfaceSymbol found {
            interfaceSymbol = found
            return true
        }
        return false
    }

    private func TryFindDelegateSymbol(
        compilation Compilation?,
        metadataName string?,
        out declaration DelegateDeclarationSyntax?
    ) bool {
        declaration = nil
        // Reuse never re-points a delegate's declaration, so read the current trees for the syntax.
        if FindDeclaredType(compilation, metadataName) is DelegateTypeSymbol found {
            declaration = FindCurrentDelegateDeclaration(compilation!!, found.Declaration) ?? found.Declaration
            return declaration != nil
        }
        return false
    }

    // A body-only edit keeps every declaration in place, so the declaration at the same position among
    // the delegates of the same file is the current form of the one the symbol holds. This keeps the
    // identity of the selected delegate, including its package and arity.
    private func FindCurrentDelegateDeclaration(
        compilation Compilation,
        original DelegateDeclarationSyntax?
    ) DelegateDeclarationSyntax? {
        if original == nil || original.SyntaxTree == nil {
            return nil
        }
        let originalTree = original.SyntaxTree
        let originals = List[DelegateDeclarationSyntax]()
        CollectDelegateDeclarations(originalTree.Root, originals)
        let index = originals.IndexOf(original)
        if index < 0 {
            return nil
        }
        let fileName = originalTree.Text?.FileName
        for tree in compilation.SyntaxTrees {
            if object.ReferenceEquals(tree, originalTree) || ServerPathIdentity.AreSame(tree.Text?.FileName, fileName) {
                let currents = List[DelegateDeclarationSyntax]()
                CollectDelegateDeclarations(tree.Root, currents)
                return if index < currents.Count {
                    currents[index]
                } else {
                    default(DelegateDeclarationSyntax?)
                }
            }
        }
        return nil
    }

    private func CollectDelegateDeclarations(root SyntaxNode, into List[DelegateDeclarationSyntax]) {
        if root is DelegateDeclarationSyntax declaration {
            into.Add(declaration)
        }
        for child in root.GetChildren() {
            CollectDelegateDeclarations(child, into)
        }
    }

    /// Asks the sibling compilation for the type it declares under the imported type's metadata name
    /// (ADR-0212 §7a): package, dot, name with generic arity, and `+` for each nesting level.
    private func FindDeclaredType(compilation Compilation?, metadataName string?) TypeSymbol? {
        if compilation == nil || string.IsNullOrEmpty(metadataName) {
            return nil
        }
        return compilation.GetTypeByMetadataName(metadataName)
    }

    private func ToLocation(token SyntaxToken?) Location? {
        if token == nil || token.IsMissing {
            return nil
        }
        let filePath = token.SyntaxTree?.Text?.FileName
        if string.IsNullOrEmpty(filePath) {
            return nil
        }
        return Location{Uri: DocumentUri.FromFileSystemPath(filePath), Range: SemanticLookup.ToRange(token)}
    }

    private func ToLocation(source PdbSourceLocator.SourceLocation) Location? {
        if string.IsNullOrEmpty(source.FilePath) {
            return nil
        }
        // PDB sequence points are 1-based; LSP positions are 0-based.
        let startLine = Math.Max(0, source.StartLine - 1)
        let startCol = Math.Max(0, source.StartColumn - 1)
        let endLine = Math.Max(0, source.EndLine - 1)
        let endCol = Math.Max(0, source.EndColumn - 1)
        return Location{
            Uri: DocumentUri.FromFileSystemPath(source.FilePath),
            Range: Range(Position(startLine, startCol), Position(endLine, endCol))
        }
    }
}
