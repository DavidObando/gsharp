// <copyright file="RepositoryPaths.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Pipeline

import GSharp.IO
import System

/// Creates the repository paths of cs2gs, which all compare in the same way.
internal shared class RepositoryPaths {
    // Windows and macOS find a file in any spelling of its name; Linux does not.
    private let comparison StringComparison = if OperatingSystem.IsWindows() || OperatingSystem.IsMacOS() {
        StringComparison.OrdinalIgnoreCase
    } else {
        StringComparison.Ordinal
    }

    /// Returns the repository path of a text.
    /// @param text The path relative to the repository root.
    /// @returns The path.
    internal func PathOf(text string) RelativePath -> RelativePath(text, comparison)

    /// Returns the repository path of a location.
    /// @param root The repository or mirror root.
    /// @param location The location of the file or directory.
    /// @returns The path relative to the root.
    internal func PathBelow(root string, location string) RelativePath -> RelativePath.From(root, location, comparison)
}
