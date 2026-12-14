// <copyright file="Adr0193SymbolicProjectionGapCallersTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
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

        let violations = List[string]()
        for path in sourceFiles {
            let relative = TestSource.RelativeStem(path)
            let tree = GSharpSourceSyntax.Parse(path)
            for id in FindProhibitedNullabilitySuppressions(tree.Root) {
                violations.Add("$relative: $id")
            }
            for reference in GSharpSourceSyntax.NameReferences(tree.Root) {
                if string.Equals(reference.Name, "MapOpenSignatureWithoutDeclarationMerge", StringComparison.Ordinal) {
                    violations.Add("$relative: ${reference.Name}")
                }
            }
        }
        Assert.Empty(violations)
    }

    @Fact
    func NullabilitySuppressionScannerDetectsMultiArgAttributeSuffixedAndMultilineForms() {
        const sample = `class Sample {
    @SuppressDiagnostic("GSA0005", "GSA0007")
    func MultiArg() { }

    @SuppressDiagnosticAttribute("GSA0008")
    func Suffixed() { }

    @SuppressDiagnostic(
        "GSA0005",
        "GSA0007"
    )
    func Multiline() { }

    @SuppressDiagnostic("GSA0005")
    func Allowed() { }
}`
        let tree = SyntaxTree.Parse(SourceText.From(sample, "Sample.gs"))
        Assert.Empty(tree.Diagnostics.Where((d GSharp.Core.CodeAnalysis.Diagnostic) -> d.IsError))
        let found = FindProhibitedNullabilitySuppressions(tree.Root).ToArray()
        Assert.Equal([]string{"GSA0007", "GSA0008", "GSA0007"}, found)
    }

    shared {
        private func FindProhibitedNullabilitySuppressions(root SyntaxNode) sequence[string] {
            for node in root.DescendantNodesAndSelf() {
                let annotations = DiagnosticSuppressionMap.GetAnnotations(node)
                if annotations.IsDefaultOrEmpty {
                    continue
                }
                for annotation in annotations {
                    if !DiagnosticSuppressionMap.IsSuppressDiagnostic(annotation) {
                        continue
                    }
                    for id in DiagnosticSuppressionMap.GetSuppressedIds(annotation) {
                        if string.Equals(id, "GSA0007", StringComparison.OrdinalIgnoreCase) || string.Equals(
                            id,
                            "GSA0008",
                            StringComparison.OrdinalIgnoreCase
                        ) {
                            yield id.ToUpperInvariant()
                        }
                    }
                }
            }
        }
    }
}
