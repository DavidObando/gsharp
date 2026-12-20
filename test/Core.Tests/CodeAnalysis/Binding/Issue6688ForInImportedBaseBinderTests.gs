// <copyright file="Issue6688ForInImportedBaseBinderTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Tests
import System.Linq
import Xunit

/// Issue #6688: a G# class without an enumerator of its own iterates as the imported base of its hierarchy.
/// The run-time cases are in `ForRangeEmitTests`; these tests cover the diagnostics.
open class Issue6688ForInImportedBaseBinderTests {
    /// An imported base without an enumerator leaves the class not iterable, and GS0116 names the class, not
    /// the base.
    @Fact
    func ImportedBaseWithoutEnumerator_ReportsTheClass() {
        let result = EmittedOracle.Evaluate(`import System

class Failure(message string) : Exception(message) {}

for item in Failure("a") {
    Console.WriteLine(item)
}`)
        let messages = result
            .Diagnostics
            .Where((d Diagnostic) -> d.Id == "GS0116")
            .Select((d Diagnostic) -> d.Message)
            .ToArray()
        Assert.Equal([]string{"Type 'Failure' is not indexable."}, messages)
    }
}
