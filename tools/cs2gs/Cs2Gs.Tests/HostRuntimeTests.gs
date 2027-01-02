// <copyright file="HostRuntimeTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import GSharp.Tests
import System
import System.Linq
import Xunit

/// Tests of the reference lists that (cref:HostRuntime) gives to the tests.
class HostRuntimeTests {
    /// A second spelling of a path that differs only in case is the same file
    /// on Windows and another file elsewhere.
    @Fact
    func AssembliesWith_ComparesPathsAsTheHostDoes() {
        let assemblies = HostRuntime.Assemblies()
        let respelled = assemblies[0].ToUpperInvariant()
        let expected = if OperatingSystem.IsWindows() { assemblies } else { assemblies.Append(respelled).ToArray() }
        Assert.Equal(expected, HostRuntime.AssembliesWith(assemblies[0], respelled))
    }
}
