// <copyright file="RepositoryPathTexts.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.Pipeline
import GSharp.IO
import System.Collections.Generic
import System.Linq

/// Converts between texts and repository paths in tests.
internal shared class RepositoryPathTexts {
    /// Returns the repository paths of the texts.
    /// @param values The texts.
    /// @returns The paths in the same order.
    internal func Of(values ...string) []RelativePath -> values
        .Select((value string) -> RepositoryPaths.PathOf(value))
        .ToArray()

    /// Returns the texts of the paths. A comparison of texts also checks the
    /// case and the separator, which equality of paths ignores.
    /// @param paths The paths.
    /// @returns The texts in the same order.
    internal func Values(paths IEnumerable[RelativePath]) []string -> paths
        .Select((path RelativePath) -> path.Value)
        .ToArray()
}
