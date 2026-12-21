// <copyright file="MapGsharpSourceRootsTask.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Gsharp.NET.Sdk.Tools

import Microsoft.Build.Framework
import Microsoft.Build.Utilities
import System
import System.Collections.Generic
import System.IO

/// Populates `MappedPath` metadata on `@(SourceRoot)` items without depending
/// on Roslyn's `Microsoft.Build.Tasks.CodeAnalysis` assembly (#6577).
/// Matches Roslyn's `/_/`, `/_1/`, ... deterministic mapping convention so
/// Source Link JSON and `/pathmap:` agree across checkout directories.
open class MapGsharpSourceRootsTask : Task {
    private var _sourceRoots []?ITaskItem = Array.Empty[ITaskItem]()

    /// Gets or sets the input `@(SourceRoot)` items.
    prop SourceRoots []?ITaskItem {
        get {
            return _sourceRoots
        }
        set {
            _sourceRoots = value
        }
    }

    /// Gets or sets whether deterministic `/_/` prefixes should be assigned.
    prop Deterministic bool

    /// Gets or sets the project directory to test against top-level source roots.
    prop ProjectDirectory string?

    /// Gets or sets the intermediate output directory to test against source roots.
    /// Relative paths are resolved from (cref:ProjectDirectory).
    prop IntermediateDirectory string?

    private var _mappedSourceRoots []ITaskItem = Array.Empty[ITaskItem]()!!

    /// Gets the deduplicated `@(SourceRoot)` items with `MappedPath` populated.
    @Output
    prop MappedSourceRoots []ITaskItem {
        get {
            return _mappedSourceRoots
        }
        private set {
            _mappedSourceRoots = value
        }
    }

    /// Gets whether (cref:ProjectDirectory) falls inside at least one top-level
    /// source root in (cref:MappedSourceRoots).
    @Output
    prop ProjectDirectoryCovered bool {
        get;
        private set;
    }

    /// Gets whether (cref:IntermediateDirectory) falls inside a top-level source root.
    @Output
    prop IntermediateDirectoryCovered bool {
        get;
        private set;
    }

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    open override func Execute() bool {
        this.ProjectDirectoryCovered = false
        this.IntermediateDirectoryCovered = false
        let items = this.SourceRoots
        if items == nil || items.Length == 0 {
            this.MappedSourceRoots = Array.Empty[ITaskItem]()!!
            return true
        }
        let comparer = if Path.DirectorySeparatorChar == '\\' {
            StringComparer.OrdinalIgnoreCase
        } else {
            StringComparer.Ordinal
        }
        let projectDir = this.ProjectDirectory
        let baseDirectory = if projectDir != nil && !string.IsNullOrWhiteSpace(projectDir) {
            Path.GetFullPath(projectDir)
        } else {
            Directory.GetCurrentDirectory()
        }
        let deduplicated = List[ITaskItem]()
        let seen = Dictionary[string, int32](comparer)
        for item in items {
            if item == nil || string.IsNullOrWhiteSpace(item.ItemSpec) {
                continue
            }
            let normalized = EnsureTrailingSeparator(Path.GetFullPath(Path.Combine(baseDirectory, item.ItemSpec)))
            if seen.TryGetValue(normalized, out var existingIndex) {
                // Preserve metadata that was absent on the first occurrence.
                let existing = deduplicated[existingIndex]
                let names = List[string]()
                for name in item.CloneCustomMetadata().Keys {
                    if name is string key {
                        names.Add(key)
                    }
                }
                names.Sort(StringComparer.Ordinal)
                for key in names {
                    if string.IsNullOrEmpty(existing.GetMetadata(key)) {
                        let value = item.GetMetadata(key)
                        if !string.IsNullOrEmpty(value) {
                            existing.SetMetadata(key, value)
                        }
                    }
                }
                continue
            }
            let copy = TaskItem(normalized)
            item.CopyMetadataTo(copy)
            seen[normalized] = deduplicated.Count
            deduplicated.Add(copy)
        }
        let normalizedProjectDir string? = if projectDir != nil && !string.IsNullOrWhiteSpace(projectDir) {
            NormalizeForPrefixMatch(Path.GetFullPath(projectDir))
        } else {
            nil
        }
        let intermediateDir = this.IntermediateDirectory
        let normalizedIntermediateDir string? = if intermediateDir != nil && !string.IsNullOrWhiteSpace(
            intermediateDir
        ) {
            let fullPath = if Path.IsPathRooted(intermediateDir) {
                Path.GetFullPath(intermediateDir)
            } else {
                Path.GetFullPath(Path.Combine(baseDirectory, intermediateDir))
            }
            NormalizeForPrefixMatch(fullPath)
        } else {
            nil
        }
        let prefixComparison = if Path.DirectorySeparatorChar == '\\' {
            StringComparison.OrdinalIgnoreCase
        } else {
            StringComparison.Ordinal
        }
        if !this.Deterministic {
            for item in deduplicated {
                item.SetMetadata("MappedPath", item.ItemSpec)
                if string.IsNullOrEmpty(item.GetMetadata("NestedRoot")) {
                    if normalizedProjectDir != nil &&
                        IsDirectoryPrefixOf(item.ItemSpec, normalizedProjectDir, prefixComparison) {
                        this.ProjectDirectoryCovered = true
                    }
                    if normalizedIntermediateDir != nil &&
                        IsDirectoryPrefixOf(item.ItemSpec, normalizedIntermediateDir, prefixComparison) {
                        this.IntermediateDirectoryCovered = true
                    }
                }
            }
            this.MappedSourceRoots = deduplicated.ToArray()
            return true
        }
        let topLevelMapped = Dictionary[string, string](comparer)
        var topLevelIndex = 0
        for item in deduplicated {
            if !string.IsNullOrEmpty(item.GetMetadata("NestedRoot")) {
                continue
            }
            let mapped = FormatTopLevelPrefix(topLevelIndex)
            topLevelIndex++
            topLevelMapped[item.ItemSpec] = mapped
            item.SetMetadata("MappedPath", mapped)
            if normalizedProjectDir != nil &&
                IsDirectoryPrefixOf(item.ItemSpec, normalizedProjectDir, prefixComparison) {
                this.ProjectDirectoryCovered = true
            }
            if normalizedIntermediateDir != nil &&
                IsDirectoryPrefixOf(item.ItemSpec, normalizedIntermediateDir, prefixComparison) {
                this.IntermediateDirectoryCovered = true
            }
        }
        for item in deduplicated {
            let nestedRoot = item.GetMetadata("NestedRoot")
            if string.IsNullOrEmpty(nestedRoot) {
                continue
            }
            let containing = item.GetMetadata("ContainingRoot")
            let normalizedContaining = if string.IsNullOrEmpty(containing) {
                string.Empty
            } else {
                EnsureTrailingSeparator(Path.GetFullPath(Path.Combine(baseDirectory, containing)))
            }
            if !string.IsNullOrEmpty(normalizedContaining) && topLevelMapped.TryGetValue(
                normalizedContaining,
                out var parentMapped
            ) {
                let relative = NormalizeNestedRoot(nestedRoot)
                item.SetMetadata("MappedPath", parentMapped + relative)
            } else {
                let mapped = FormatTopLevelPrefix(topLevelIndex)
                topLevelIndex++
                item.SetMetadata("MappedPath", mapped)
            }
        }
        this.MappedSourceRoots = deduplicated.ToArray()
        return true
    }

    shared {
        private func FormatTopLevelPrefix(index int32) string -> if index == 0 {
            "/_/"
        } else {
            "/_$index/"
        }

        private func EnsureTrailingSeparator(path string) string {
            if path.EndsWith(Path.DirectorySeparatorChar.ToString(), StringComparison.Ordinal) || path.EndsWith(
                Path.AltDirectorySeparatorChar.ToString(),
                StringComparison.Ordinal
            ) {
                return path
            }
            return path + Path.DirectorySeparatorChar.ToString()
        }

        private func NormalizeNestedRoot(nestedRoot string) string {
            let normalized = nestedRoot.Replace('\\', '/').TrimStart([]char{'/'})
            if normalized.Length == 0 || normalized.EndsWith("/", StringComparison.Ordinal) {
                return normalized
            }
            return normalized + "/"
        }

        private func NormalizeForPrefixMatch(path string) string {
            let normalized = path.Replace('\\', '/')
            if normalized.EndsWith("/", StringComparison.Ordinal) {
                return normalized
            }
            return normalized + "/"
        }

        private func IsDirectoryPrefixOf(root string, normalizedTarget string, comparison StringComparison) bool {
            let normalizedRoot = NormalizeForPrefixMatch(Path.GetFullPath(root))
            return normalizedTarget.StartsWith(normalizedRoot, comparison)
        }
    }
}
