// <copyright file="RepositoryPathsTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.Pipeline
import System
import System.IO
import Xunit

/// Covers the comparison that (cref:RepositoryPaths) gives to every path.
class RepositoryPathsTests {
    private let ignoresCase bool = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()

    @Fact
    func PathOf_DistinguishesCaseOnlyOnLinux() {
        Assert.Equal(this.ignoresCase, RepositoryPaths.PathOf("src/A.cs").Equals(RepositoryPaths.PathOf("SRC/a.cs")))
    }

    @Fact
    func PathBelow_ComparesAsPathOf() {
        let root = Path.GetTempPath()
        let path = RepositoryPaths.PathBelow(root, Path.Combine(root, "src", "A.cs"))
        Assert.True(path.Equals(RepositoryPaths.PathOf("src/A.cs")))
        Assert.Equal(this.ignoresCase, path.Equals(RepositoryPaths.PathOf("SRC/a.cs")))
    }
}
