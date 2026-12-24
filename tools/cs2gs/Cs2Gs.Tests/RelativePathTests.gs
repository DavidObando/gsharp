// <copyright file="RelativePathTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import GSharp.IO
import System
import System.Collections.Generic
import System.IO
import Xunit

/// Covers the forms, the comparison and the operations of (cref:RelativePath).
class RelativePathTests {
    private let platformPath string = Path.Combine("src", "App", "Program.cs")

    @Fact
    func Value_OfPlatformPath_IsSeparatedBySlash() {
        Assert.Equal("src/App/Program.cs", RelativePath(this.platformPath).Value)
        Assert.Equal("src/App/Program.cs", RelativePath(this.platformPath).ToString())
    }

    @Fact
    func Value_OfBackslash_FollowsThePlatform() {
        let expected = if OperatingSystem.IsWindows() { "src/A.cs" } else { "src\\A.cs" }
        Assert.Equal(expected, RelativePath("src\\A.cs").Value)
    }

    @Fact
    func LocationIn_CombinesRootAndPlatformPath() {
        let root = Path.GetTempPath()
        Assert.Equal(Path.Combine(root, this.platformPath), RelativePath("src/App/Program.cs").LocationIn(root))
    }

    @Fact
    func From_Location_IsSeparatedBySlash() {
        let root = Path.GetTempPath()
        Assert.Equal("src/App/Program.cs", RelativePath.From(root, Path.Combine(root, this.platformPath)).Value)
    }

    @Theory
    @InlineData(StringComparison.Ordinal, false)
    @InlineData(StringComparison.OrdinalIgnoreCase, true)
    func Equals_FollowsTheComparison(comparison StringComparison, expected bool) {
        let path = RelativePath("src/App/Program.cs", comparison)
        let other = RelativePath("SRC/app/program.CS", comparison)
        Assert.Equal(expected, path.Equals(other))
        Assert.Equal(expected, path.Equals(cast[object](other)))
        Assert.True(path.Equals(RelativePath("src/App/Program.cs", comparison)))
        Assert.False(path.Equals(RelativePath("src/App/Other.cs", comparison)))
    }

    @Fact
    func Equals_OfDifferentComparisons_IsFalse() {
        let exact = RelativePath("src/App/Program.cs")
        let relaxed = RelativePath("src/App/Program.cs", StringComparison.OrdinalIgnoreCase)
        Assert.False(exact.Equals(relaxed))
        Assert.False(relaxed.Equals(exact))
    }

    @Theory
    @InlineData(StringComparison.Ordinal, false)
    @InlineData(StringComparison.OrdinalIgnoreCase, true)
    func HashSet_FollowsTheComparison(comparison StringComparison, expected bool) {
        let paths = HashSet[RelativePath]([]RelativePath{RelativePath("src/App/Program.cs", comparison)})
        Assert.Equal(expected, paths.Contains(RelativePath("SRC/app/program.CS", comparison)))
    }

    @Theory
    @InlineData(StringComparison.Ordinal, false)
    @InlineData(StringComparison.OrdinalIgnoreCase, true)
    func IsUnder_FollowsTheComparison(comparison StringComparison, expected bool) {
        let path = RelativePath("src/App/Nested/A.cs", comparison)
        Assert.Equal(expected, path.IsUnder(RelativePath("SRC/app", comparison)))
    }

    @Theory
    @InlineData("src/App/Nested/A.cs", "src/App", true)
    @InlineData("src/Application/A.cs", "src/App", false)
    @InlineData("src/App", "src/App", false)
    @InlineData("A.cs", "", true)
    func IsUnder_ComparesWholeDirectoryNames(path string, directory string, expected bool) {
        Assert.Equal(expected, RelativePath(path).IsUnder(RelativePath(directory)))
    }

    @Theory
    @InlineData("..", true)
    @InlineData("../A.cs", true)
    @InlineData("..cache/A.cs", false)
    @InlineData("src/A.cs", false)
    @InlineData("", false)
    func IsOutside_ComparesWholeDirectoryNames(path string, expected bool) {
        Assert.Equal(expected, RelativePath(path).IsOutside)
    }

    @Fact
    func IsOutside_OfRootedPath_IsTrue() {
        Assert.True(RelativePath(Path.GetTempPath()).IsOutside)
    }

    @Theory
    @InlineData("src/App/Program.cs", "src/App")
    @InlineData("src", "")
    @InlineData("", "")
    func Directory_IsTheContainingDirectory(path string, expected string) {
        Assert.Equal(expected, RelativePath(path).Directory.Value)
    }

    @Fact
    func Directory_KeepsTheComparison() {
        let directory = RelativePath("src/A.cs", StringComparison.OrdinalIgnoreCase).Directory
        Assert.True(directory.Equals(RelativePath("SRC", StringComparison.OrdinalIgnoreCase)))
    }

    @Theory
    @InlineData("src/App.CS", true)
    @InlineData("src/App.csproj", false)
    @InlineData("src/cs", false)
    func HasExtension_ComparesTheWholeExtension(path string, expected bool) {
        Assert.Equal(expected, RelativePath(path).HasExtension(".cs"))
    }

    @Fact
    func WithExtension_ReplacesTheLastExtension() {
        Assert.Equal("src/App.g.gs", RelativePath("src/App.g.cs").WithExtension(".gs").Value)
    }

    @Fact
    func WithExtension_KeepsTheComparison() {
        let path = RelativePath("src/A.cs", StringComparison.OrdinalIgnoreCase).WithExtension(".gs")
        Assert.True(path.Equals(RelativePath("SRC/a.gs", StringComparison.OrdinalIgnoreCase)))
    }
}
