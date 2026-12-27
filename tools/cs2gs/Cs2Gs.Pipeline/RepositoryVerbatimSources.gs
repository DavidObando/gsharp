// <copyright file="RepositoryVerbatimSources.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Pipeline

import GSharp.IO
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text
import System.Text.RegularExpressions
import System.Xml.Linq
import System.Xml

/// Issue #4850: the single decision point for which checked-in `.cs`
/// files a repository mirror carries VERBATIM instead of translating.
/// @remarks A `.cs` file is translated when a translated project compiles it, or,
/// failing that, as an orphan. That is wrong for a `.cs` file a project
/// references as DATA or as foreign input rather than as source it compiles:
/// a `None`/`Content`/`EmbeddedResource` item (translation-test
/// fixtures a test reads as text) or a `Compile` item of an already-G#
/// project (`ForeignCompile.gsproj` lists `ThisAssembly.cs` for the
/// SDK to translate at build time). Translating those silently rewrites the
/// data and leaves the project pointing at a file the mirror no longer has.
///
/// The rule: a `.cs` file matched by any item of a repository project file
/// other than a `Compile` item of a translated (`.csproj`, shared
/// `.props`/`.targets`) project is copied verbatim. A file that is
/// both (compiled by a translated project AND referenced as data) is
/// translated and ALSO copied. Item operations are applied in document order
/// per item type, as MSBuild does. Includes that cannot be resolved statically
/// (unknown MSBuild properties) and explicitly name `.cs` files are
/// reported as warnings rather than guessed at.
internal shared class RepositoryVerbatimSources {
    private data class ItemOperation(Remove bool, Conditional bool, Matches []Regex, Excludes []Regex) : IEquatable[
        ItemOperation
    ] { }

    private let ProjectExtensions []string = []string{".csproj", ".gsproj", ".props", ".targets"}
    private let DotnetRunInvocationRegex Regex = Regex(
        "dotnet(?:\"\\s*,\\s*\"|'\\s*,\\s*'|\\s+)run\\b[^\\r\\n;\\]]*",
        RegexOptions.CultureInvariant
    )
    private let QuotedPathSlashRegex Regex = Regex("(?:\"\\s*/\\s*\"|'\\s*/\\s*')", RegexOptions.CultureInvariant)

    /// Computes the `.cs` inventory entries copied verbatim.
    /// @param sourceRoot The repository source root.
    /// @param inventory The repository inventory (root-relative paths).
    /// @param warnings Receives unresolvable-include warnings, or `null` to ignore them.
    /// @returns The matching inventory entries.
    internal func Compute(
        sourceRoot string?,
        inventory IReadOnlyList[RelativePath]?,
        warnings ICollection[string]? = nil
    ) ISet[RelativePath] {
        let (verbatim, _) = ComputeCore(sourceRoot, inventory, warnings)
        return verbatim
    }

    /// Issue #4867: computes the `.cs` inventory entries that are only referenced
    /// as data under a condition or inside a target, so the mirror both copies the
    /// `.cs` file and translates it as an orphan if no project compiles it.
    internal func ComputeCopyAndTranslate(sourceRoot string?, inventory IReadOnlyList[RelativePath]?) ISet[
        RelativePath
    ] {
        let (_, copyAndTranslate) = ComputeCore(sourceRoot, inventory, warnings: nil)
        return copyAndTranslate
    }

    private func ComputeCore(sourceRoot string?, inventory IReadOnlyList[RelativePath]?, warnings ICollection[string]?)(
        Verbatim ISet[RelativePath],
        CopyAndTranslate ISet[RelativePath]
    ) {
        let verbatim = HashSet[RelativePath]()
        let unconditional = HashSet[RelativePath]()
        let copyAndTranslate = HashSet[RelativePath]()
        let csharpFiles = inventory!!.Where((path RelativePath) -> path.HasExtension(".cs")).ToList()
        if csharpFiles.Count == 0 {
            return (verbatim, copyAndTranslate)
        }
        let root = Path.GetFullPath(sourceRoot!!)
        // Issue #4897: a file-based C# helper invoked via `dotnet run ... <file>.cs`
        // in a repository script (`build/selfhost/PeBodyMutations.cs`) must stay C#.
        for scriptPath in inventory!!.Where(IsScriptFile) {
            try {
                let fullScript = scriptPath.LocationIn(root)
                if !File.Exists(fullScript) {
                    continue
                }
                let text = File.ReadAllText(fullScript)
                if !text.Contains("dotnet", StringComparison.Ordinal) ||
                    !text.Contains("run", StringComparison.Ordinal) {
                    continue
                }
                for source in csharpFiles {
                    if IsReferencedByDotnetRun(scriptPath, text, source) {
                        verbatim.Add(source)
                        unconditional.Add(source)
                    }
                }
            } catch (IOException) {
                /* An unreadable script contributes no verbatim-source paths. */
            }
        }
        let documents = List[(Path RelativePath, Document XDocument)]()
        let sharedByPath = Dictionary[RelativePath, (Path RelativePath, Document XDocument)]()
        for path in inventory!!.Where((path RelativePath) -> ProjectExtensions.Any(path.HasExtension)) {
            try {
                let document = XDocument.Load(path.LocationIn(root))
                documents.Add((path, document))
                if IsSharedFile(path) {
                    sharedByPath[path] = (path, document)
                }
            } catch (ex Exception) when ex is XmlException || ex is IOException {
                continue
            }
        }
        let reportedWarnings = HashSet[string](StringComparer.Ordinal)
        for (projectPath, projectDocument) in documents {
            if IsSharedFile(projectPath) {
                continue
            }
            let projectDirectory = projectPath.Directory
            let isGsharp = projectPath.HasExtension(".gsproj")
            let operations = Dictionary[string, List[ItemOperation]](StringComparer.OrdinalIgnoreCase)
            let visiting = HashSet[RelativePath]()
            if FindNearestDirectoryBuildFile(projectDirectory, "Directory.Build.props", sharedByPath) is {} dirProps {
                CollectDocumentOperations(
                    root,
                    dirProps.Path,
                    dirProps.Document,
                    projectDirectory,
                    isGsharp,
                    false,
                    sharedByPath,
                    visiting,
                    operations,
                    warnings,
                    reportedWarnings
                )
            }
            CollectDocumentOperations(
                root,
                projectPath,
                projectDocument,
                projectDirectory,
                isGsharp,
                false,
                sharedByPath,
                visiting,
                operations,
                warnings,
                reportedWarnings
            )
            if FindNearestDirectoryBuildFile(
                projectDirectory,
                "Directory.Build.targets",
                sharedByPath
            ) is {} dirTargets {
                CollectDocumentOperations(
                    root,
                    dirTargets.Path,
                    dirTargets.Document,
                    projectDirectory,
                    isGsharp,
                    false,
                    sharedByPath,
                    visiting,
                    operations,
                    warnings,
                    reportedWarnings
                )
            }
            for list in operations.Values {
                for source in csharpFiles {
                    var isUnconditional = false
                    var isConditional = false
                    for operation in list {
                        if !operation.Matches.Any((r Regex) -> r.IsMatch(source.Value)) {
                            continue
                        }
                        if operation.Remove {
                            isUnconditional = false
                            isConditional = false
                        } else if !operation.Excludes.Any((r Regex) -> r.IsMatch(source.Value)) {
                            if operation.Conditional {
                                isConditional = true
                            } else {
                                isUnconditional = true
                            }
                        }
                    }
                    if isUnconditional {
                        verbatim.Add(source)
                        unconditional.Add(source)
                        copyAndTranslate.Remove(source)
                    } else if isConditional {
                        verbatim.Add(source)
                        if !unconditional.Contains(source) {
                            copyAndTranslate.Add(source)
                        }
                    }
                }
            }
        }
        return (verbatim, copyAndTranslate)
    }

    private func CollectDocumentOperations(
        sourceRoot string,
        documentPath RelativePath,
        document XDocument,
        projectDirectory RelativePath,
        isGsharp bool,
        inheritedConditional bool,
        sharedByPath Dictionary[RelativePath, (Path RelativePath, Document XDocument)],
        visiting HashSet[RelativePath],
        operations Dictionary[string, List[ItemOperation]],
        warnings ICollection[string]?,
        reportedWarnings HashSet[string]
    ) {
        if document.Root == nil || !visiting.Add(documentPath) {
            return
        }
        try {
            let documentDirectory = documentPath.Directory
            let relativeDirectories = []RelativePath{projectDirectory}
            let anchoredDirectories = []RelativePath{documentDirectory}
            for element in document.Root!!.Descendants() {
                if element.Name.LocalName.Equals("Import", StringComparison.OrdinalIgnoreCase) {
                    let importAttr string? = element.Attribute(XName?("Project")!!)?.Value
                    let importConditional = inheritedConditional || IsConditionalOrDynamic(element)
                    for importedPath in ResolveImportedPaths(
                        importAttr,
                        sourceRoot,
                        documentDirectory,
                        projectDirectory,
                        sharedByPath
                    ) {
                        if sharedByPath.TryGetValue(importedPath, out var imported) {
                            CollectDocumentOperations(
                                sourceRoot,
                                imported.Path,
                                imported.Document,
                                projectDirectory,
                                isGsharp,
                                importConditional,
                                sharedByPath,
                                visiting,
                                operations,
                                warnings,
                                reportedWarnings
                            )
                        }
                    }
                    continue
                }
                if element.Parent == nil ||
                    !element.Parent!!.Name.LocalName.Equals("ItemGroup", StringComparison.OrdinalIgnoreCase) {
                    continue
                }
                let itemName = element.Name.LocalName
                let isCompile = itemName.Equals("Compile", StringComparison.OrdinalIgnoreCase)
                if !isGsharp && isCompile {
                    continue
                }
                if !operations.TryGetValue(itemName, out var list) {
                    operations[itemName] = (list = List[ItemOperation]())
                }
                let conditional = inheritedConditional || IsConditionalOrDynamic(element)
                let remove string? = element.Attribute(XName?("Remove")!!)?.Value
                if remove != nil && !conditional {
                    list.Add(
                        ItemOperation(
                            true,
                            false,
                            Patterns(remove, itemName, relativeDirectories, anchoredDirectories, nil).ToArray(),
                            Array.Empty[Regex]()
                        )
                    )
                }
                let value string? = element.Attribute(XName?("Include")!!)?.Value
                if value == nil {
                    continue
                }
                let unresolved List[string]? = if warnings == nil { default(List[string]?) } else { List[string]() }
                list.Add(
                    ItemOperation(
                        false,
                        conditional && !isCompile,
                        Patterns(value, itemName, relativeDirectories, anchoredDirectories, unresolved).ToArray(),
                        Patterns(
                            element.Attribute(XName?("Exclude")!!)?.Value,
                            itemName,
                            relativeDirectories,
                            anchoredDirectories,
                            nil
                        ).ToArray()
                    )
                )
                if unresolved != nil {
                    for text in unresolved {
                        let message = "'$documentPath' $itemName item '$text' uses an MSBuild expression this " +
                            "mirror cannot resolve; if it names .cs files they will be translated, not copied."
                        if reportedWarnings.Add(message) {
                            warnings!!.Add(message)
                        }
                    }
                }
            }
        } finally {
            visiting.Remove(documentPath)
        }
    }

    private func FindNearestDirectoryBuildFile(
        projectDirectory RelativePath,
        fileName string,
        sharedByPath Dictionary[RelativePath, (Path RelativePath, Document XDocument)]
    )(Path RelativePath, Document XDocument)? {
        var current = projectDirectory
        while true {
            let isRoot = current.Value.Length == 0
            let candidate = RepositoryPaths.PathOf(if isRoot { fileName } else { "$current/$fileName" })
            if sharedByPath.TryGetValue(candidate, out var found) {
                return found
            }
            if isRoot {
                return nil
            }
            current = current.Directory
        }
    }

    private func ResolveImportedPaths(
        importValue string?,
        sourceRoot string,
        documentDirectory RelativePath,
        projectDirectory RelativePath,
        sharedByPath Dictionary[RelativePath, (Path RelativePath, Document XDocument)]
    ) IReadOnlyList[RelativePath] {
        let root = RepositoryPaths.PathOf(string.Empty)
        let results = List[RelativePath]()
        if string.IsNullOrWhiteSpace(importValue) {
            return results
        }
        for raw in importValue.Split(';', StringSplitOptions.RemoveEmptyEntries) {
            let trimmed = raw.Trim()
            let usesThisFileDir = trimmed.Contains("$$(MSBuildThisFileDirectory)", StringComparison.OrdinalIgnoreCase)
            let usesProjectDir = trimmed.Contains("$$(MSBuildProjectDirectory)", StringComparison.OrdinalIgnoreCase)
            var text = trimmed
                .Replace("$$(MSBuildThisFileDirectory)", string.Empty, StringComparison.OrdinalIgnoreCase)
                .Replace("$$(MSBuildProjectDirectory)", string.Empty, StringComparison.OrdinalIgnoreCase)
                .Replace('\\', '/')
            if usesThisFileDir || usesProjectDir {
                text = text.TrimStart('/')
            }
            if text.Contains("$$(", StringComparison.Ordinal) ||
                text.Contains("@(", StringComparison.Ordinal) ||
                text.Contains("%(", StringComparison.Ordinal) {
                continue
            }
            var resolved string? = nil
            if !usesThisFileDir && !usesProjectDir && Path.IsPathRooted(trimmed) {
                if text.Contains('*', StringComparison.Ordinal) || text.Contains('?', StringComparison.Ordinal) {
                    let normalizedRoot = sourceRoot.Replace('\\', '/').TrimEnd('/')
                    if text.StartsWith(normalizedRoot + "/", StringComparison.OrdinalIgnoreCase) {
                        resolved = Resolve(root, text.Substring(normalizedRoot.Length + 1))
                    }
                } else {
                    let fullImported = Path.GetFullPath(text)
                    let relative = RepositoryPaths.PathBelow(sourceRoot, fullImported)
                    if !relative.IsOutside {
                        resolved = Resolve(root, relative.Value)
                    }
                }
            } else {
                let baseDir = if usesProjectDir { projectDirectory } else { documentDirectory }
                resolved = Resolve(baseDir, text)
            }
            if resolved == nil {
                continue
            }
            if resolved.Contains('*', StringComparison.Ordinal) || resolved.Contains('?', StringComparison.Ordinal) {
                let regex = GlobToRegex(resolved)
                for candidate in sharedByPath
                    .Keys
                    .Where((k RelativePath) -> regex.IsMatch(k.Value))
                    .OrderBy((k RelativePath) -> k.Value, StringComparer.OrdinalIgnoreCase) {
                    results.Add(candidate)
                }
            } else if sharedByPath.TryGetValue(RepositoryPaths.PathOf(resolved), out var shared_) {
                results.Add(shared_.Path)
            }
        }
        return results
    }

    private func Patterns(
        itemValue string?,
        itemName string,
        relativeDirectories IReadOnlyList[RelativePath],
        anchoredDirectories IReadOnlyList[RelativePath],
        unresolved ICollection[string]?
    ) sequence[Regex] {
        if string.IsNullOrWhiteSpace(itemValue) {
            yield break
        }
        for raw in itemValue.Split(';', StringSplitOptions.RemoveEmptyEntries) {
            // The two directory anchors resolve to the file's own directory,
            // which Resolve prepends once below; substituting the directory
            // here too would duplicate it.
            let anchoredToFile = raw.Contains("$$(MSBuildThisFileDirectory)", StringComparison.OrdinalIgnoreCase)
            let text = raw
                .Trim()
                .Replace("$$(MSBuildThisFileDirectory)", string.Empty, StringComparison.OrdinalIgnoreCase)
                .Replace("$$(MSBuildProjectDirectory)", string.Empty, StringComparison.OrdinalIgnoreCase)
                .Replace('\\', '/')
            if text.Contains("$$(", StringComparison.Ordinal) ||
                text.Contains("@(", StringComparison.Ordinal) ||
                text.Contains("%(", StringComparison.Ordinal) {
                if unresolved != nil && CouldMatchCSharpSource(itemName, text) {
                    unresolved.Add(raw.Trim())
                }
                continue
            }
            for baseDirectory in if anchoredToFile { anchoredDirectories } else { relativeDirectories } {
                let resolved string? = Resolve(baseDirectory, text)
                if resolved != nil {
                    yield GlobToRegex(resolved)
                }
            }
        }
    }

    private func CouldMatchCSharpSource(itemName string, text string) bool {
        if text.EndsWith(".cs", StringComparison.OrdinalIgnoreCase) {
            return true
        }
        if itemName.StartsWith("_", StringComparison.Ordinal) {
            return false
        }
        if text.Contains("PublishDir", StringComparison.OrdinalIgnoreCase) ||
            text.Contains("OutputDir", StringComparison.OrdinalIgnoreCase) ||
            text.Contains("OutDir", StringComparison.OrdinalIgnoreCase) ||
            text.Contains("OutputPath", StringComparison.OrdinalIgnoreCase) ||
            text.Contains("Intermediate", StringComparison.OrdinalIgnoreCase) ||
            text.Contains("StageDir", StringComparison.OrdinalIgnoreCase) {
            return false
        }
        let lastSegment = text.Split('/').Last()
        return (
            lastSegment.Contains('*', StringComparison.Ordinal) || lastSegment.Contains('?', StringComparison.Ordinal)
        ) &&
            !lastSegment.Contains('.', StringComparison.Ordinal)
    }

    private func IsScriptFile(path RelativePath) bool -> path.HasExtension(".py") || path.HasExtension(".sh")

    private func IsReferencedByDotnetRun(scriptPath RelativePath, scriptText string, source RelativePath) bool {
        let scriptDirectory = scriptPath.Directory
        let scriptRelative = if scriptDirectory.Value.Length > 0 && source.IsUnder(scriptDirectory) {
            source.Value.Substring(scriptDirectory.Value.Length + 1)
        } else {
            default(string?)
        }
        for match_ in DotnetRunInvocationRegex.Matches(scriptText) {
            let normalizedInvocation = QuotedPathSlashRegex.Replace(match_.Value.Replace('\\', '/'), "/")
            if ContainsBoundaryPath(normalizedInvocation, source.Value) ||
                (
                    scriptRelative != nil &&
                        scriptRelative.Contains('/', StringComparison.Ordinal) &&
                        ContainsBoundaryPath(normalizedInvocation, scriptRelative)
                ) {
                return true
            }
        }
        return false
    }

    private func ContainsBoundaryPath(haystack string, needle string) bool {
        var index = haystack.IndexOf(needle, StringComparison.OrdinalIgnoreCase)
        while index >= 0 {
            let beforeOk = index == 0 ||
                haystack[index - 1] == '/' ||
                haystack[index - 1] == '"' ||
                haystack[index - 1] == '\'' ||
                char.IsWhiteSpace(haystack[index - 1])
            let end = index + needle.Length
            let afterOk = end == haystack.Length ||
                haystack[end] == '"' ||
                haystack[end] == '\'' ||
                haystack[end] == ',' ||
                haystack[end] == ')' ||
                char.IsWhiteSpace(haystack[end])
            if beforeOk && afterOk {
                return true
            }
            index = haystack.IndexOf(needle, index + 1, StringComparison.OrdinalIgnoreCase)
        }
        return false
    }

    private func Resolve(directory RelativePath, path string) string? {
        let segments = List[string](directory.Value.Split('/', StringSplitOptions.RemoveEmptyEntries))
        for segment in path.Split('/', StringSplitOptions.RemoveEmptyEntries) {
            if segment == "." {
                continue
            }
            if segment == ".." {
                if segments.Count == 0 {
                    return nil
                }
                segments.RemoveAt(segments.Count - 1)
                continue
            }
            segments.Add(segment)
        }
        return string.Join('/', segments)
    }

    private func GlobToRegex(glob string) Regex {
        let pattern = StringBuilder("^")
        for var i = 0; i < glob.Length; i++ {
            let c = glob[i]
            if c == '*' && i + 1 < glob.Length && glob[i + 1] == '*' {
                let followedBySlash = i + 2 < glob.Length && glob[i + 2] == '/'
                pattern.Append(if followedBySlash { "(?:.*/)?" } else { ".*" })
                i += if followedBySlash { 2 } else { 1 }
            } else if c == '*' {
                pattern.Append("[^/]*")
            } else if c == '?' {
                pattern.Append("[^/]")
            } else {
                pattern.Append(Regex.Escape(c.ToString()))
            }
        }
        pattern.Append('$')
        return Regex(pattern.ToString(), RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)
    }

    private func IsAtOrAbove(ancestor string, directory string) bool -> ancestor.Length == 0 ||
        directory.Equals(ancestor, StringComparison.OrdinalIgnoreCase) ||
        directory.StartsWith(ancestor + "/", StringComparison.OrdinalIgnoreCase)

    private func IsSharedFile(path RelativePath) bool -> path.HasExtension(".props") || path.HasExtension(".targets")

    private func ImportedFileNames(document XDocument) HashSet[string] {
        let names = HashSet[string](StringComparer.OrdinalIgnoreCase)
        for import_ in document
            .Descendants()
            .Where((e XElement) -> e.Name.LocalName.Equals("Import", StringComparison.OrdinalIgnoreCase)) {
            let project string? = import_.Attribute(XName?("Project")!!)?.Value
            if !string.IsNullOrWhiteSpace(project) {
                names.Add(project.Replace('\\', '/').Split('/').Last().Trim())
            }
        }
        return names
    }

    private func ImportClosure(direct HashSet[string], sharedImports Dictionary[string, HashSet[string]]) HashSet[
        string
    ] {
        let closure = HashSet[string](direct, StringComparer.OrdinalIgnoreCase)
        let pending = Queue[string](direct)
        while pending.Count > 0 {
            if sharedImports.TryGetValue(pending.Dequeue(), out var next) {
                for name in next.Where(closure.Add) {
                    pending.Enqueue(name)
                }
            }
        }
        return closure
    }

    private func IsConditionalOrDynamic(item XElement) bool -> item
        .AncestorsAndSelf()
        .Any(
            (e XElement) -> e.Attribute(XName?("Condition")!!) != nil ||
                e.Name.LocalName.Equals("Target", StringComparison.OrdinalIgnoreCase)
        )
}
