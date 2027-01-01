// <copyright file="ProgramOutputNormalizationCodeFixProvider.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.InternalAnalyzers

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.CodeFixes
import GSharp.Core.CodeAnalysis.Syntax
import System.Collections.Immutable
import System.Linq

/// Fixes GSA0011: wraps the program output in `ProgramOutput.Text(...)`
/// where the file is in or imports `GSharp.Tests`, and in the qualified
/// `GSharp.Tests.ProgramOutput.Text(...)` otherwise. A compilation without
/// that helper gets no fix: its project has to link the helper first.
@GSharpCodeFixProvider
class ProgramOutputNormalizationCodeFixProvider : GSharpCodeFixProvider {
    const EquivalenceKey string = "GSA0011.NormalizeProgramOutput"

    override prop FixableDiagnosticIds ImmutableArray[string] -> ImmutableArray.Create("GSA0011")

    override prop Id string -> "GSharp.InternalAnalyzers.NormalizeProgramOutput"

    override func RegisterCodeFixes(context CodeFixContext) {
        let span = context.Diagnostic.Location.Span
        var output ExpressionSyntax? = nil
        for node in context.Tree.Root.DescendantNodes() {
            if node is ExpressionSyntax expression &&
                expression.Span.Start == span.Start &&
                expression.Span.Length == span.Length {
                output = expression
                break
            }
        }
        if output == nil {
            return
        }
        if context.SemanticModel.LookupSymbols(span.Start, "ProgramOutput", context.CancellationToken).IsEmpty {
            return
        }
        let helper = if SeesHelperPackage(context.Tree.Root) {
            "ProgramOutput.Text"
        } else {
            HelperPackage + ".ProgramOutput.Text"
        }
        context.RegisterFix(
            "Wrap in $helper(...)",
            EquivalenceKey,
            Applicability.MachineApplicable,
            func(editor SyntaxEditor) {
                editor.ReplaceNode(output, "$helper(${editor.OriginalText(output)})")
            }
        )
    }

    shared {
        private const HelperPackage string = "GSharp.Tests"

        /// Whether the file is in, or imports, `ProgramOutput`'s package.
        private func SeesHelperPackage(root CompilationUnitSyntax) bool {
            for member in root.Members {
                if member is PackageSyntax declared && NameOf(declared.Identifiers) == HelperPackage {
                    return true
                }
                if member is ImportSyntax imported &&
                    imported.AliasIdentifier == nil &&
                    NameOf(imported.Identifiers) == HelperPackage {
                    return true
                }
            }
            return false
        }

        private func NameOf(identifiers ImmutableArray[SyntaxToken]) string -> string.Join(
            ".",
            identifiers.Select((t SyntaxToken) -> t.Text)
        )
    }
}
