// <copyright file="Adr0193SymbolicProjectionGapCallersTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.Tests
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import Xunit

/// ADR-0193 Phase 4 (issue #4363): the Phase 2 symbolic-projection gap
/// member `MemberLookup.MapOpenSignatureWithoutDeclarationMerge` and its
/// single GSA0007 suppression are gone. This test pins that the unmerged
/// gap helper does not return and that `src/Core/CodeAnalysis` carries zero
/// GSA0007 or GSA0008 suppressions.
class Adr0193SymbolicProjectionGapCallersTests {
    @Fact
    func SymbolicProjectionGapMemberIsRemovedAndNoNullabilityAnalyzerSuppressionsRemain() {
        const All = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static | BindingFlags.DeclaredOnly
        Assert.Empty(typeof(MemberLookup).GetMember("MapOpenSignatureWithoutDeclarationMerge", All))

        let sourceFiles = TestSource.SourceFiles(SearchOption.AllDirectories, "src/Core/CodeAnalysis").ToArray()
        Assert.NotEmpty(sourceFiles)

        let suppressions = List[string]()
        for path in sourceFiles {
            let text = File.ReadAllText(path)
            if text.Contains("SuppressDiagnostic(\"GSA0007\"", StringComparison.Ordinal) || text.Contains(
                "pragma warning disable GSA0007",
                StringComparison.Ordinal
            ) {
                suppressions.Add("${TestSource.RelativeStem(path)}: GSA0007")
            }
            if text.Contains("SuppressDiagnostic(\"GSA0008\"", StringComparison.Ordinal) || text.Contains(
                "pragma warning disable GSA0008",
                StringComparison.Ordinal
            ) {
                suppressions.Add("${TestSource.RelativeStem(path)}: GSA0008")
            }
            if text.Contains("MapOpenSignatureWithoutDeclarationMerge", StringComparison.Ordinal) {
                suppressions.Add("${TestSource.RelativeStem(path)}: MapOpenSignatureWithoutDeclarationMerge")
            }
        }
        Assert.Empty(suppressions)
    }
}
