// <copyright file="RepositoryMirror.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Pipeline

import GSharp.IO
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Xml.Linq
import Cs2Gs.Translator.Loading

/// Creates the non-source portion of an exact repository mirror.
internal shared class RepositoryMirror {
    internal func Prepare(
        sourceRoot string?,
        destinationRoot string?,
        generatedProjectPaths IReadOnlyDictionary[string, string]? = nil,
        excludedScope RepositoryExcludedScope? = nil
    ) IReadOnlyList[RelativePath] {
        let source = Path.GetFullPath(sourceRoot!!)
        let destination = Path.GetFullPath(destinationRoot!!)
        ValidateDestination(source, destination)
        let files = RepositoryFileInventory.Enumerate(source)
        let verbatim = RepositoryVerbatimSources.Compute(source, files)
        let copyAndTranslate = RepositoryVerbatimSources.ComputeCopyAndTranslate(source, files)
        ValidateCollisions(files, verbatim, copyAndTranslate, source, excludedScope)
        RepositoryGitMetadata.Prepare(source, destination)
        for relativePath in files {
            if (relativePath.HasExtension(".cs") && !verbatim.Contains(relativePath)) ||
                relativePath.HasExtension(".csproj") ||
                relativePath.HasExtension(".sln") ||
                relativePath.HasExtension(".slnx") {
                continue
            }
            let target = relativePath.LocationIn(destination)
            Directory.CreateDirectory(Path.GetDirectoryName(target)!!)
            CopyFile(relativePath.LocationIn(source), target, source, destination, generatedProjectPaths)
        }
        return files
    }

    /// Issue #3772: mirrors the project files of excluded projects that have
    /// nothing to translate.
    /// @remarks (cref:Prepare) skips every `.csproj` because the translated
    /// `.gsproj` normally replaces it. For a project the run excluded
    /// there is no `.gsproj`, so the mirror ends up with the project's
    /// directory but no project — a half project. That is fine when the
    /// sources are missing too (they were `.cs` files nobody translated),
    /// but wrong when they are all still there, which is the case for a
    /// project excluded because it is ALREADY G# (`src/Sdk/Gsharp.Extensions`):
    /// the mirror carries its complete `.gs` source set and drops only the
    /// file that makes it buildable, breaking every consumer that references it.
    ///
    /// The rule is therefore "the mirror never contains a half project": an
    /// excluded project whose sources are all mirrored verbatim (it declares no
    /// `.cs` file under its own directory) keeps its project file, with
    /// project references retargeted to the generated projects.
    /// @param sourceRoot The repository source root.
    /// @param destinationRoot The mirror root.
    /// @param sourceFiles The repository inventory, relative to [`sourceRoot`](paramref).
    /// @param excludedScope The run's excluded scope.
    /// @param generatedProjectPaths Source project path to generated project path.
    /// @param sdkMoniker The pinned `Gsharp.NET.Sdk` moniker every mirrored project builds with.
    /// @returns The mirror-relative paths of the project files written.
    internal func MirrorExcludedProjects(
        sourceRoot string?,
        destinationRoot string?,
        sourceFiles IReadOnlyList[RelativePath]?,
        excludedScope RepositoryExcludedScope?,
        generatedProjectPaths IReadOnlyDictionary[string, string]?,
        sdkMoniker string
    ) IReadOnlyList[RelativePath] {
        var excludedScope = excludedScope
        excludedScope ??= RepositoryExcludedScope.None
        let source = Path.GetFullPath(sourceRoot!!)
        let destination = Path.GetFullPath(destinationRoot!!)
        let csharpSourceDirectories = HashSet[RelativePath]()
        for path in sourceFiles!!.Where((path RelativePath) -> path.HasExtension(".cs")) {
            var directory = path.Directory
            while directory.Value.Length > 0 && csharpSourceDirectories.Add(directory) {
                directory = directory.Directory
            }
        }
        let written = List[RelativePath]()
        for path in sourceFiles!! {
            if !path.HasExtension(".csproj") ||
                !excludedScope.IsExcluded(path) ||
                csharpSourceDirectories.Contains(path.Directory) {
                continue
            }
            let target = path.LocationIn(destination)
            Directory.CreateDirectory(Path.GetDirectoryName(target)!!)
            let project = XDocument.Load(path.LocationIn(source), LoadOptions.PreserveWhitespace)
            RetargetProjectReferences(project, source, destination, path, generatedProjectPaths)
            RebindToPinnedSdk(project, sdkMoniker)
            project.Save(target, SaveOptions.DisableFormatting)
            written.Add(path)
        }
        return written
    }

    /// Issue #4350: copies explicitly-passthrough C# projects and sources into
    /// the migrated repository without translating them.
    /// @param sourceRoot The repository source root.
    /// @param destinationRoot The migrated repository root.
    /// @param sourceFiles The repository inventory.
    /// @param passthroughScope The projects and sources selected for passthrough.
    /// @param generatedProjectPaths Source project path to generated project path.
    /// @returns The mirror-relative project and source paths written.
    internal func MirrorPassthroughProjects(
        sourceRoot string?,
        destinationRoot string?,
        sourceFiles IReadOnlyList[RelativePath]?,
        passthroughScope RepositoryExcludedScope?,
        generatedProjectPaths IReadOnlyDictionary[string, string]?
    ) IReadOnlyList[RelativePath] {
        var passthroughScope = passthroughScope
        passthroughScope ??= RepositoryExcludedScope.None
        let source = Path.GetFullPath(sourceRoot!!)
        let destination = Path.GetFullPath(destinationRoot!!)
        let written = List[RelativePath]()
        for path in sourceFiles!! {
            if !passthroughScope.IsExcluded(path) {
                continue
            }
            if !path.HasExtension(".cs") && !path.HasExtension(".csproj") {
                continue
            }
            let sourcePath = path.LocationIn(source)
            let targetPath = path.LocationIn(destination)
            Directory.CreateDirectory(Path.GetDirectoryName(targetPath)!!)
            if path.HasExtension(".csproj") {
                let project = XDocument.Load(sourcePath, LoadOptions.PreserveWhitespace)
                RetargetProjectReferences(project, source, destination, path, generatedProjectPaths)
                project.Save(targetPath, SaveOptions.DisableFormatting)
            } else {
                File.Copy(sourcePath, targetPath, overwrite: true)
            }
            written.Add(path)
        }
        return written
    }

    /// Rebinds mirrored G# SDK declarations in projects and shared MSBuild files.
    /// @param destinationRoot The mirrored repository root.
    /// @param sdkMoniker The run's SDK moniker.
    /// @param excludedScope Optional excluded scope whose projects keep their own SDK pins.
    internal func RebindMirroredSdkFiles(
        destinationRoot string?,
        sdkMoniker string,
        excludedScope RepositoryExcludedScope? = nil
    ) {
        let fullDest = Path.GetFullPath(destinationRoot!!)
        for path in SdkPin.BuildableSdkFilePaths(destinationRoot) {
            if excludedScope != nil && excludedScope.IsExcluded(RepositoryPaths.PathBelow(fullDest, path)) {
                continue
            }
            let project = XDocument.Load(path, LoadOptions.PreserveWhitespace)
            if project.Root == nil ||
                !SdkPin
                    .ProjectSdkNames(project.Root)
                    .Any((name string) -> string.Equals(name, SdkPin.PackageId, StringComparison.OrdinalIgnoreCase)) {
                continue
            }
            SdkPin.RebindProjectSdk(project.Root, sdkMoniker)
            project.Save(path, SaveOptions.DisableFormatting)
        }
    }

    internal func ValidateCompleted(
        sourceRoot string?,
        destinationRoot string?,
        sourceFiles IReadOnlyList[RelativePath]?,
        additionalFiles IEnumerable[RelativePath]? = nil,
        excludedScope RepositoryExcludedScope? = nil,
        translatedSourceFiles IEnumerable[string]? = nil
    ) {
        var excludedScope = excludedScope
        // Issue #3580: sources a targeted run's --exclude removed from scope
        // have no TRANSLATED mirrors by design — the completeness contract
        // applies only to in-scope files. Only the translated shapes are
        // filtered (.cs → .gs, .csproj → .gsproj); every other file was
        // copied verbatim by Prepare regardless of scope and stays expected.
        excludedScope ??= RepositoryExcludedScope.None
        let verbatim = RepositoryVerbatimSources.Compute(sourceRoot, sourceFiles)
        let copyAndTranslate = RepositoryVerbatimSources.ComputeCopyAndTranslate(sourceRoot, sourceFiles)
        let expected = sourceFiles!!
            .Where(
                (path RelativePath) -> {
                    let translated = (path.HasExtension(".cs") && !verbatim.Contains(path)) ||
                        path.HasExtension(".csproj")
                    return !translated || !excludedScope!!.IsExcluded(path)
                }
            )
            .SelectMany(
                func(path RelativePath) IEnumerable[RelativePath] {
                    return DestinationRelativePaths(path, verbatim, copyAndTranslate, sourceRoot, excludedScope)
                }
            )
            .ToHashSet()
        if additionalFiles != nil {
            expected.UnionWith(
                additionalFiles.Where((path RelativePath) -> !RepositoryFileInventory.HasExcludedDirectory(path.Value))
            )
        }
        // Issue #3993: an excluded project may link a shared source that an
        // included project also evaluates. The exclusion scope alone cannot
        // decide ownership; the repository-wide translation manifest can.
        if translatedSourceFiles != nil {
            let source = Path.GetFullPath(sourceRoot!!)
            expected.UnionWith(
                translatedSourceFiles
                    .Select((path string) -> RepositoryPaths.PathBelow(source, Path.GetFullPath(path)))
                    .Where((path RelativePath) -> !RepositoryFileInventory.HasExcludedDirectory(path.Value))
                    .SelectMany(
                        func(path RelativePath) IEnumerable[RelativePath] {
                            return DestinationRelativePaths(path, nil)
                        }
                    )
            )
        }
        if !sourceFiles!!.Any((path RelativePath) -> path.HasExtension(".sln") || path.HasExtension(".slnx")) {
            expected.Add(RepositoryPaths.PathOf(DirectoryInfo(Path.GetFullPath(sourceRoot!!)).Name + ".slnx"))
        }
        // Issue #3580: compiling the mirrored projects (the via-sdk stage
        // builds INSIDE the destination) leaves bin/obj build outputs there.
        // The source inventory never lists those directories, so the
        // destination walk must skip them by the same rule or every build
        // artifact reads as "unexpected".
        let actual = Directory
            .EnumerateFiles(destinationRoot!!, "*", SearchOption.AllDirectories)
            .Select((path string) -> RepositoryPaths.PathBelow(destinationRoot!!, path))
            .Where((path RelativePath) -> !RepositoryFileInventory.HasExcludedDirectory(path.Value))
            .ToHashSet()
        let missing string? = expected
            .Except(actual)
            .Select((path RelativePath) -> path.Value)
            .OrderBy((x string) -> x)
            .FirstOrDefault()
        if missing != nil {
            throw InvalidOperationException(
                "Repository migration did not produce expected file '$missing'. " +
                    "Ensure every checked-in C# file is included by a migrated project."
            )
        }
        let unexpected string? = actual
            .Except(expected)
            .Select((path RelativePath) -> path.Value)
            .OrderBy((x string) -> x)
            .FirstOrDefault()
        if unexpected != nil {
            throw InvalidOperationException("Repository migration produced unexpected file '$unexpected'.")
        }
    }

    internal func ValidateDestination(sourceRoot string, destinationRoot string) {
        if !Directory.Exists(sourceRoot) {
            throw DirectoryNotFoundException("Source directory not found: $sourceRoot")
        }
        if string.Equals(sourceRoot, destinationRoot, StringComparison.OrdinalIgnoreCase) {
            throw InvalidOperationException("The migration destination must differ from the source directory.")
        }
        if IsUnderDirectory(destinationRoot, sourceRoot) || IsUnderDirectory(sourceRoot, destinationRoot) {
            throw InvalidOperationException("The migration source and destination must not contain one another.")
        }
        if Directory.Exists(destinationRoot) && Directory.EnumerateFileSystemEntries(destinationRoot).Any() {
            throw InvalidOperationException("Migration destination must be empty: $destinationRoot")
        }
    }

    private func ValidateCollisions(
        files IEnumerable[RelativePath],
        verbatim ISet[RelativePath],
        copyAndTranslate ISet[RelativePath]? = nil,
        sourceRoot string? = nil,
        excludedScope RepositoryExcludedScope? = nil
    ) {
        let destinations = Dictionary[RelativePath, RelativePath]()
        for source in files {
            for destination in DestinationRelativePaths(source, verbatim, copyAndTranslate, sourceRoot, excludedScope) {
                if destinations.TryGetValue(destination, out var prior) && !prior.Equals(source) {
                    throw InvalidOperationException(
                        "Migration output collision: '$prior' and '$source' both map to '$destination'."
                    )
                }
                destinations[destination] = source
            }
        }
    }

    private func RetargetProjectReferences(
        project XDocument,
        sourceRoot string,
        destinationRoot string,
        relativeProjectPath RelativePath,
        generatedProjectPaths IReadOnlyDictionary[string, string]?
    ) {
        if generatedProjectPaths == nil || generatedProjectPaths.Count == 0 {
            return
        }
        let sourceDirectory string? = Path.GetDirectoryName(relativeProjectPath.LocationIn(sourceRoot))
        let destinationDirectory string? = Path.GetDirectoryName(relativeProjectPath.LocationIn(destinationRoot))
        let mappedExpressions = GSharpProjectTransformer.RewriteDeclaredProjectPathExpressions(
            project,
            sourceDirectory,
            destinationDirectory,
            generatedProjectPaths
        )
        GSharpProjectTransformer.SplitMixedProjectReferencesForMirror(
            project,
            mappedExpressions,
            sourceDirectory,
            destinationDirectory,
            generatedProjectPaths
        )
        GSharpProjectTransformer.RewriteNestedProjectPathsForMirror(
            project,
            sourceDirectory,
            destinationDirectory,
            generatedProjectPaths
        )
        for reference in project
            .Descendants()
            .Where(
                (element XElement) -> element
                    .Name
                    .LocalName
                    .Equals("ProjectReference", StringComparison.OrdinalIgnoreCase)
            )
            .ToList() {
            let include XAttribute? = reference.Attribute(XName?("Include")!!)
            if include == nil ||
                GSharpProjectTransformer.TryRewriteExpression(
                    include,
                    mappedExpressions,
                    sourceDirectory,
                    destinationDirectory,
                    generatedProjectPaths
                ) {
                continue
            }
            let referenced = Path.GetFullPath(
                Path.Combine(
                    sourceDirectory!!,
                    include.Value.Replace('\\', Path.DirectorySeparatorChar).Replace('/', Path.DirectorySeparatorChar)
                )
            )
            if generatedProjectPaths.TryGetValue(referenced, out var generated) {
                include.Value = Path.GetRelativePath(destinationDirectory!!, generated).Replace('\\', '/')
            }
        }
    }

    /// Rebinds a mirrored project onto the pinned `Gsharp.NET.Sdk`, the way
    /// every other project in the mirror is built.
    /// @remarks The one project this applies to today, `src/Sdk/Gsharp.Extensions`,
    /// is built in the source repository by the BOOTSTRAP SDK: it resolves
    /// `gsc.dll` and the build task out of `out/bin/<cfg>/` at
    /// project-evaluation time, which exists there only because the repo build
    /// orders the compiler first. A mirror has no such ordering — the shards
    /// build one app each on a clean runner — so the bootstrap's
    /// `UsingTask` condition is false and the build dies with MSB4036
    /// before anything is compiled. The mirror does not need the bootstrap at
    /// all: it exists to break a cycle (an assembly cannot reference itself
    /// while being built) that a PINNED SDK package does not have. Rebinding
    /// costs the toolchain-only project references, which are exactly the
    /// bootstrap's build-ordering arrows.
    private func RebindToPinnedSdk(project XDocument, sdkMoniker string) {
        if string.IsNullOrEmpty(sdkMoniker) || project.Root == nil {
            return
        }
        // Bootstrap projects can explicitly import Microsoft.NET.Sdk before
        // their bootstrap targets; both imports must still be replaced.
        let bootstrapImports = project
            .Root!!
            .Descendants()
            .Where(
                (element XElement) -> element.Name.LocalName.Equals("Import", StringComparison.OrdinalIgnoreCase) &&
                    element
                        .Attribute(XName?("Project")!!)
                        ?.Value
                        ?.Contains("Gsharp.NET.Sdk.Bootstrap", StringComparison.OrdinalIgnoreCase) == true
            )
            .ToArray()
        let bootstrapProject = bootstrapImports.Length > 0
        if !bootstrapProject && SdkPin.RebindProjectSdk(project.Root, sdkMoniker) {
            return
        }
        for import_ in project
            .Root!!
            .Descendants()
            .Where((element XElement) -> element.Name.LocalName.Equals("Import", StringComparison.OrdinalIgnoreCase))
            .ToList() {
            let importedSdk string? = import_.Attribute(XName?("Sdk")!!)?.Value
            if !bootstrapImports.Contains(import_) &&
                (
                    string.IsNullOrWhiteSpace(importedSdk) ||
                        (
                            !SdkPin.IsGsharpSdkAttribute(importedSdk) &&
                                !string.Equals(
                                    importedSdk.Trim(),
                                    "Microsoft.NET.Sdk",
                                    StringComparison.OrdinalIgnoreCase
                                )
                        )
                ) {
                continue
            }
            import_.Remove()
        }
        SdkPin.RebindProjectSdk(project.Root, sdkMoniker, migrateCSharpSdk: true)
        for reference in project
            .Root!!
            .Descendants()
            .Where(
                (element XElement) -> element
                    .Name
                    .LocalName
                    .Equals("ProjectReference", StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(
                        element.Attribute(XName?("ReferenceOutputAssembly")!!)?.Value?.Trim(),
                        "false",
                        StringComparison.OrdinalIgnoreCase
                    )
            )
            .ToList() {
            reference.Remove()
        }
        // Issue #4897 / #4915: once rebound to `<Project Sdk="Gsharp.NET.Sdk">`,
        // `<DocumentationFile>$(IntermediateOutputPath)...</DocumentationFile>` in
        // the project body evaluates before Sdk.targets defines IntermediateOutputPath,
        // dropping the XML file into the project source directory.
        for docFile in project
            .Root!!
            .Descendants()
            .Where(
                (element XElement) -> element
                    .Name
                    .LocalName
                    .Equals("DocumentationFile", StringComparison.OrdinalIgnoreCase)
            ) {
            if docFile.Value.Contains("$$(IntermediateOutputPath)", StringComparison.OrdinalIgnoreCase) {
                docFile.Value = docFile.Value.Replace(
                    "$$(IntermediateOutputPath)",
                    "$$(OutputPath)",
                    StringComparison.OrdinalIgnoreCase
                )
            }
        }
    }

    private func CopyFile(
        source string,
        destination string,
        sourceRoot string,
        destinationRoot string,
        generatedProjectPaths IReadOnlyDictionary[string, string]?
    ) {
        let fileName = Path.GetFileName(source)
        let extension = Path.GetExtension(source)
        var content string? = nil
        var changed = false
        if fileName.Equals("Directory.Build.props", StringComparison.OrdinalIgnoreCase) ||
            fileName.Equals("Directory.Packages.props", StringComparison.OrdinalIgnoreCase) {
            content = File.ReadAllText(source)
            if NerdbankGitVersioningPolicy.TryBumpProjectXml(content, out var bumped) {
                content = bumped
                changed = true
            }
        }
        if (
            extension.Equals(".props", StringComparison.OrdinalIgnoreCase) ||
                extension.Equals(".targets", StringComparison.OrdinalIgnoreCase)
        ) &&
            generatedProjectPaths != nil &&
            generatedProjectPaths.Count != 0 {
            content ??= File.ReadAllText(source)
            let document = XDocument.Parse(content, LoadOptions.PreserveWhitespace)
            if GSharpProjectTransformer.RewriteProjectItemPaths(
                document,
                Path.GetDirectoryName(source),
                Path.GetDirectoryName(destination),
                sourceRoot,
                destinationRoot,
                generatedProjectPaths
            ) {
                document.Save(destination, SaveOptions.DisableFormatting)
                return
            }
        }
        let normalizedSource = source.Replace('\\', '/')
        if fileName.Equals("Sync.gs", StringComparison.OrdinalIgnoreCase) &&
            (
                normalizedSource.EndsWith("/Gsharp.Extensions/Sync/Sync.gs", StringComparison.OrdinalIgnoreCase) ||
                    normalizedSource.Equals("Gsharp.Extensions/Sync/Sync.gs", StringComparison.OrdinalIgnoreCase)
            ) {
            content = File.ReadAllText(source)
            let rewritten = content.Replace(
                "class SyncMap[K, V any] {",
                "class SyncMap[K notnull, V any] {",
                StringComparison.Ordinal
            )
            if !string.Equals(content, rewritten, StringComparison.Ordinal) {
                content = rewritten
                changed = true
            }
        }
        if changed {
            File.WriteAllText(destination, content)
            return
        }
        File.Copy(source, destination)
    }

    // A legacy `.sln` produces TWO mirrored files, not a rename: the solution
    // keeps its own name (issue #3772 — the repository's own sources anchor
    // the repository root by that file name, so renaming it makes the mirror
    // internally inconsistent) and the `.slnx` conversion is emitted beside it
    // because only the XML format can type-tag a `.gsproj`.
    //
    // Issue #4850: a `.cs` file in `verbatim` (RepositoryVerbatimSources) is
    // copied as itself, not translated to `.gs`.
    private func DestinationRelativePaths(
        source RelativePath,
        verbatim ISet[RelativePath]?,
        copyAndTranslate ISet[RelativePath]? = nil,
        sourceRoot string? = nil,
        excludedScope RepositoryExcludedScope? = nil
    ) sequence[RelativePath] {
        if source.HasExtension(".cs") && copyAndTranslate != nil && copyAndTranslate.Contains(source) {
            yield source
            if excludedScope == nil || !excludedScope.IsExcluded(source) {
                yield source.WithExtension(".gs")
            }
            yield break
        }
        if source.HasExtension(".cs") && verbatim != nil && verbatim.Contains(source) {
            yield source
            yield break
        }
        if source.HasExtension(".cs") {
            yield source.WithExtension(".gs")
            yield break
        }
        if source.HasExtension(".csproj") {
            yield source.WithExtension(".gsproj")
            yield break
        }
        if source.HasExtension(".sln") {
            yield source
            let fullRoot string? = if sourceRoot == nil { default(string?) } else { Path.GetFullPath(sourceRoot) }
            let isTemplateOrExcluded = (excludedScope != nil && excludedScope.IsExcluded(source)) ||
                (fullRoot != nil && SdkPin.IsTemplatePayload(Path.GetFullPath(source.LocationIn(fullRoot)), fullRoot))
            if !isTemplateOrExcluded {
                yield source.WithExtension(".slnx")
            }
            yield break
        }
        yield source
    }

    private func IsUnderDirectory(path string, directory string) bool {
        let relative = Path.GetRelativePath(directory, path)
        return !Path.IsPathRooted(relative) &&
            !relative.Equals("..", StringComparison.Ordinal) &&
            !relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal) &&
            !relative.StartsWith(".." + Path.AltDirectorySeparatorChar, StringComparison.Ordinal)
    }
}
