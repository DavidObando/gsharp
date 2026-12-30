// <copyright file="StrictIlVerifier.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.Pipeline
import GSharp.Tests
import System
import System.Collections.Generic
import System.Linq
import Xunit

/// Verifies the IL of an assembly and accepts no error. The stage under test,
/// (cref:IlVerifyRunner), accepts the known false positives of ilverify. A test
/// that uses this type shows that its assembly does not need them.
internal shared class StrictIlVerifier {
    /// Verifies an assembly that needs only the runtime of the test host.
    /// @param image The assembly to verify.
    func Verify(image string) {
        VerifyWith(image)
    }

    /// Verifies an assembly that also needs other assemblies.
    /// @param image The assembly to verify.
    /// @param additionalReferences The assemblies beside the runtime of the test host.
    /// @returns The output of ilverify and its arguments.
    func VerifyWith(image string, additionalReferences ...string) string -> VerifyAgainst(
        image,
        HostRuntime.Assemblies().Concat(additionalReferences).Distinct()
    )

    /// Verifies an assembly against exactly the given references.
    /// @param image The assembly to verify.
    /// @param references All assemblies that it can refer to, with the runtime.
    /// @returns The output of ilverify and its arguments.
    func VerifyAgainst(image string, references IEnumerable[string]) string {
        using let command = IlVerifyCommand(image, references)
        let result = ProcessRunner.Run("dotnet", command.DotnetArguments, IlVerifyRunner().RepoRoot)
        let report = result.Output + "\nilverify " + string.Join(" ", command.Arguments)
        Assert.False(result.TimedOut, report)
        Assert.True(result.ExitCode == 0, report)
        // An exit code of 0 alone does not show that anything was verified.
        Assert.Contains("All Classes and Methods", result.Output, StringComparison.Ordinal)
        return report
    }
}
