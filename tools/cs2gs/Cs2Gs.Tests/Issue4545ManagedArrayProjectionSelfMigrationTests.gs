// <copyright file="Issue4545ManagedArrayProjectionSelfMigrationTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Pipeline
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Threading.Tasks
import Xunit

class Issue4545ManagedArrayProjectionSelfMigrationTests {
    @Fact
    async func ProjectionStateTranslatesWithExplicitNullableStorage() {
        // The state file and its owner (DocumentTranslationState) are pinned as
        // frozen C# snapshots (#4661), so the translator regression they guard
        // survives the compiler becoming G#.
        let snapshots []string = []string{"DocumentTranslationState", "ManagedReferenceArrayNullableState"}
        let project = CSharpProjectLoader.LoadInMemory(
            snapshots.Select((name string) -> (name + ".cs", FrozenCompilerSnapshots.Read(name + ".cs.txt"))).ToArray()
        )
        Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
        Assert.Equal(2, project.Documents.Count)
        let translatedByName = Dictionary[string, string](StringComparer.Ordinal)
        for document in project.Documents {
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            translatedByName[Path.GetFileNameWithoutExtension(document.FilePath)] = GSharpPrinter.Print(
                CSharpToGSharpTranslator(preservePartialParts: true).TranslateDocument(document, context)
            )
            Assert.DoesNotContain(
                context.Diagnostics,
                (d TranslationDiagnostic) -> d.DiagnosticId != CSharpToGSharpTranslator.GenericStoreBridgeDiagnosticId
            )
        }
        Assert.Contains(
            "ManagedReferenceArrayNullable",
            SelfMigratedCompilerSource.Compact(translatedByName["DocumentTranslationState"]),
            StringComparison.Ordinal
        )
        let translatedState = translatedByName["ManagedReferenceArrayNullableState"]
        let state = translatedState.Replace(
            "Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax",
            "ExpressionSyntax",
            StringComparison.Ordinal
        )
        Assert.Contains("Dictionary[ExpressionSyntax, ITypeSymbol?]", state, StringComparison.Ordinal)
        Assert.Contains("Dictionary[ITypeSymbol, GTypeReference?]", state, StringComparison.Ordinal)
        Assert.Contains("Dictionary[ILocalSymbol, ITypeSymbol?]", state, StringComparison.Ordinal)
        Assert.Contains("Dictionary[ExpressionSyntax, IMethodSymbol?]", state, StringComparison.Ordinal)
        Assert.Contains("[length]NullableTypeSymbolSlot", state, StringComparison.Ordinal)
        Assert.Contains("HasValue", state, StringComparison.Ordinal)
        Assert.DoesNotContain("prop this[index int32]", state, StringComparison.Ordinal)
        // The Invocations half guards the committed translator source itself: its
        // G# is translated from the C# until the cut-over and is the committed
        // .gs afterwards (#4661). Whitespace-insensitive, since layout differs.
        let own = await SelfMigratedCompilerSource.LoadAsync(
            "tools/cs2gs/Cs2Gs.Translator",
            preservePartialParts: true,
            "CSharpToGSharpTranslator.Invocations"
        )
        let diagnostics = own["CSharpToGSharpTranslator.Invocations"].Diagnostics
        Assert.DoesNotContain(
            diagnostics,
            // Assertions on returns the translator widened to `T?` are reported (#6702).
            (d TranslationDiagnostic) -> d.DiagnosticId != CSharpToGSharpTranslator.GenericStoreBridgeDiagnosticId &&
                d.DiagnosticId != CSharpToGSharpTranslator.ImportedNonNullBridgeDiagnosticId &&
                d.DiagnosticId != CSharpToGSharpTranslator.InsertedNullAssertionDiagnosticId
        )
        // Oblivious values with no null evidence are not reported (#6702).
        Assert.DoesNotContain(
            diagnostics,
            (d TranslationDiagnostic) -> d.DiagnosticId == CSharpToGSharpTranslator.InsertedNullAssertionDiagnosticId &&
                (d.Message ?? "").Contains("LiteralExpression.String(name)", StringComparison.Ordinal)
        )
        let bridges = diagnostics
            .Where(
                (
                    d TranslationDiagnostic
                ) -> d.DiagnosticId == CSharpToGSharpTranslator.ImportedNonNullBridgeDiagnosticId
            )
            .ToList()
        if SelfMigratedCompilerSource.IsGSharp {
            Assert.Empty(bridges)
        } else {
            let positions = bridges
                .Select((d TranslationDiagnostic) -> d.Location!!.GetLineSpan().StartLinePosition)
                .Select((p Microsoft.CodeAnalysis.Text.LinePosition) -> "${p.Line + 1}:${p.Character + 1}")
            Assert.Equal(
                []string{
                    "205:25",
                    "290:21",
                    "982:56",
                    "1158:17",
                    "1407:82",
                    "1413:109",
                    "1530:41",
                    "1589:32",
                    "1597:28",
                    "2994:39",
                    "3034:38",
                    "3034:67",
                    "3089:35",
                    "3551:122",
                    "3682:34",
                    "4381:38",
                    "6184:21",
                    "6666:21",
                    "6672:21",
                    "6834:21",
                    "7184:44",
                    "7399:35",
                    "7405:35"
                },
                positions
            )
            Assert.All(bridges, (d TranslationDiagnostic) -> Assert.Equal(TranslationSeverity.Warning, d.Severity))
            let first = Assert.Single(
                bridges.Where((d TranslationDiagnostic) -> d.Location!!.GetLineSpan().StartLinePosition.Line == 204)
            )
            Assert.Contains("List<GExpression>.Add(GExpression) parameter 'item'", first.Message)
            Assert.Contains("this.BuildOptionalParameterDefault(", first.Message)
        }
        let invocations = SelfMigratedCompilerSource.Compact(own["CSharpToGSharpTranslator.Invocations"].Text)
        let recordTypeParameters = invocations.IndexOf("letRecordWidenedTypeParameters", StringComparison.Ordinal)
        let recordArguments = invocations.IndexOf("letRecordWidenedArguments", StringComparison.Ordinal)
        Assert.True(recordTypeParameters >= 0)
        Assert.True(recordArguments > recordTypeParameters)
        Assert.Contains("NullableTypeSymbolSlots(method.TypeArguments.Length)", invocations, StringComparison.Ordinal)
        Assert.Contains("ifmember==nil", invocations, StringComparison.Ordinal)
        Assert.True(
            invocations.Contains("RecordContainingTypeArgument(", StringComparison.Ordinal) ||
                invocations.Contains("RecordContainingTypeArguments(", StringComparison.Ordinal)
        )
        Assert.Contains("lettupleElement", invocations, StringComparison.Ordinal)
        Assert.DoesNotContain(
            "RecordContainingTypeArgument(member.ContainingType",
            invocations,
            StringComparison.Ordinal
        )
    }
}
