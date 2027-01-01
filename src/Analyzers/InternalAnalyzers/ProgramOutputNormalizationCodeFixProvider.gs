// <copyright file="ProgramOutputNormalizationCodeFixProvider.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.InternalAnalyzers

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.CodeFixes
import GSharp.Core.CodeAnalysis.Symbols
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
        let helperType = context.Compilation.GetTypeByMetadataName(
            HelperPackage + "." + HelperName,
            context.CancellationToken
        )
        if helperType == nil || !helperType.GetMembers().Any((m Symbol) -> m.Name == "Text") {
            return
        }
        let helper = if SeesHelperPackage(context.Tree.Root) && ShortNameIsHelper(context, span.Start) {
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

        private const HelperName string = "ProgramOutput"

        /// Whether `ProgramOutput` at [`position`](paramref) is a type, not a local, a member or an alias of
        /// another type, and no other package declares a type of that name. The qualified name is right in every other case.
        private func ShortNameIsHelper(context CodeFixContext, position int32) bool {
            let visible = context.SemanticModel.LookupSymbols(position, HelperName, context.CancellationToken)
            let globals = context.Compilation.GlobalScope
            return visible.All((s Symbol) -> s is TypeSymbol && s.ContainingType == nil && s.Name == HelperName) &&
                globals.Structs.Count((s StructSymbol) -> s.Name == HelperName) == 1 &&
                !globals.Interfaces.Any((s InterfaceSymbol) -> s.Name == HelperName) &&
                !globals.Enums.Any((s EnumSymbol) -> s.Name == HelperName) &&
                !globals.Delegates.Any((s DelegateTypeSymbol) -> s.Name == HelperName)
        }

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
