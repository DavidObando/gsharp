// <copyright file="Issue5144LanguageServerHandleBackedTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.LanguageServer.Tests

import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Documentation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Symbols.Display
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.LanguageServer
import GSharp.LanguageServer.Protocol
import GSharp.Tests
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.RegularExpressions
import Xunit

/// ADR-0209 PR 6b (#5144): verifies that `src/LanguageServer/` contains zero `.ClrType`,
/// `FromClrType`, or `System.Reflection` member queries, and that hover, completion,
/// documentation, member lookup, and cross-assembly navigation operate on handle-backed
/// imported symbols whose `ClrType` is `nil`.
open class Issue5144LanguageServerHandleBackedTests {
    private let ForbiddenPatterns[]Regex = []Regex{
        Regex("\\.ClrType\\b"),
        Regex("\\bFromClrType\\b"),
        Regex("(?m)^import\\s+System\\.Reflection\\s*$"),
        Regex("\\bImportedTypeSymbol\\.Get\\s*\\("),
        Regex("\\.ImportedMember\\b"),
        Regex(
            "\\b(?:MemberInfo|MethodInfo|PropertyInfo|FieldInfo|EventInfo|ConstructorInfo|ParameterInfo|BindingFlags|ClrTypeUtilities)\\b"
        )
    }

    @Fact
    func LanguageServerSource_ContainsZeroClrTypeOrReflectionMemberQueries() {
        let repoRoot = RepositoryRootMarker.Locate()
        Assert.NotNull(repoRoot)
        let serverDir = Path.Combine(repoRoot!!, "src", "LanguageServer")
        Assert.True(Directory.Exists(serverDir), "Expected LanguageServer source directory at $serverDir")
        let files = Directory.GetFiles(serverDir, "*.gs", SearchOption.AllDirectories)
        Assert.NotEmpty(files)
        let violations = List[string]()
        for file in files {
            let relative = Path.GetRelativePath(repoRoot, file)
            let content = File.ReadAllText(file)
            for pattern in ForbiddenPatterns {
                for match in pattern.Matches(content) {
                    let line = content.Take(match.Index).Count((c char) -> c == '\n') + 1
                    violations.Add("$relative:$line matched ${pattern}: '${match.Value}'")
                }
            }
        }
        Assert.True(
            violations.Count == 0,
            "src/LanguageServer must not reference ClrType or System.Reflection member APIs:\n" + string.Join(
                "\n",
                violations
            )
        )
    }

    @Fact
    func HandleBackedSymbols_WithNilClrType_DriveDisplayDocsLookupNavigationHoverAndCompletion() {
        let previous = Environment.GetEnvironmentVariable("GSHARP_METADATA_MODEL")
        Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", "handles")
        try {
            let testAssemblyPath = typeof(Issue5144LanguageServerHandleBackedTests).Assembly.Location
            using let resolver = ReferenceResolver.WithReferences([]string{testAssemblyPath})

            // 1. Type and nested-type resolution return handle-backed symbols with ClrType == nil.
            Assert.True(resolver.TryResolveTypeSymbol("System.Text.StringBuilder", out var sbType))
            Assert.Null(sbType.ClrType)
            Assert.True(ImportedSymbolQueries.IsImportedType(sbType))

            Assert.True(resolver.TryResolveTypeSymbol("System.Collections.Generic.List`1", out var listType))
            Assert.Null(listType.ClrType)
            Assert.True(resolver.TryResolveNestedTypeSymbol(listType, "Enumerator", out var enumeratorType))
            Assert.Null(enumeratorType.ClrType)
            Assert.True(ImportedSymbolQueries.TryGetTypeMetadata(enumeratorType, out var enumMeta))
            Assert.Equal("System.Collections.Generic.List`1+Enumerator", enumMeta.MetadataFullName)

            // 2. SymbolDisplay and AssemblyDocumentationProvider work on ClrType == nil symbols.
            Assert.Equal(
                "class System.Text.StringBuilder",
                SymbolDisplay.ToImportedDisplayString(sbType, SymbolDisplayFormat.Hover)
            )
            let sbDocs = AssemblyDocumentationProvider.ResolveSymbol(sbType)
            Assert.NotNull(sbDocs)

            // 3. SemanticModel.LookupMembers enumerates handle-backed members on a ClrType == nil receiver.
            const source = `package Demo
import System
import System.Text

func Use() {
    let sb = StringBuilder()
    let n = sb.Length
    Console.WriteLine(n)
}
`
            let tree = SyntaxTree.Parse(SourceText.From(source, "Demo.gs"))
            let compilation = Compilation(resolver, tree)
            let members = compilation.GetSemanticModel(tree).LookupMembers(0, sbType)
            Assert.NotEmpty(members)
            let lengthProp = Assert.Single(members, (m Symbol) -> m is PropertySymbol && m.Name == "Length")
            Assert.True(BoundSemantics.IsImportedMember(lengthProp))
            Assert.Equal(
                "System.Text.StringBuilder.Length int32 { get; set; }",
                SymbolDisplay.ToImportedDisplayString(lengthProp, SymbolDisplayFormat.Hover, compilation)
            )
            let clearMethod = Assert.Single(
                members,
                (m Symbol) -> ImportedSymbolQueries.IsImportedMethod(m) && m.Name == "Clear"
            )
            Assert.True(BoundSemantics.IsImportedMember(clearMethod))
            Assert.Equal(
                "func (System.Text.StringBuilder) Clear() System.Text.StringBuilder",
                SymbolDisplay.ToImportedDisplayString(clearMethod, SymbolDisplayFormat.Hover, compilation)
            )
            // StringBuilder overrides Object.ToString(): hierarchy walk must not return duplicate ToString().
            let toStringMethods = members.Where(
                (m Symbol) -> ImportedSymbolQueries.IsImportedMethod(m) && m.Name == "ToString"
            )
                .ToList()
            Assert.Equal(2, toStringMethods.Count)
            Assert.Single(
                toStringMethods,
                (m Symbol) -> SymbolDisplay.ToImportedDisplayString(m, SymbolDisplayFormat.Hover, compilation) ==
                "func (System.Text.StringBuilder) ToString() string"
            )
            let clearMeta = BoundSemantics.GetImportedMemberMetadata(clearMethod)
            Assert.NotNull(clearMeta)
            Assert.Equal(ImportedMemberKind.Method, clearMeta!!.Kind)
            Assert.Equal("System.Text.StringBuilder", clearMeta?.DeclaringType?.MetadataFullName)

            // 4. CrossAssemblyDefinitionResolver resolves a ClrType == nil type & method via sibling project and PDB.
            Assert.True(
                resolver.TryResolveTypeSymbol(
                    "GSharp.LanguageServer.Tests.Issue5144LanguageServerHandleBackedTests",
                    out var selfType
                )
            )
            Assert.Null(selfType.ClrType)
            let selfMembers = compilation.GetSemanticModel(tree).LookupMembers(0, selfType, "PdbTargetMarker")
            let markerMethod = Assert.Single(selfMembers)
            var pdbLoc Location? = nil
            Assert.True(CrossAssemblyDefinitionResolver.TryResolveMember(workspace: nil, markerMethod, out pdbLoc))
            Assert.NotNull(pdbLoc)
            Assert.Equal(
                "Issue5144LanguageServerHandleBackedTests",
                Path.GetFileNameWithoutExtension(pdbLoc!!.Uri!!.GetFileSystemPath())
            )

            // 5. HoverComputer and CompletionComputer work end-to-end with the handles-backed resolver.
            let lines = Enumerable.Range(0, source.Length).Where((i int32) -> source[i] == '\n').ToList()
            let content = DocumentContent(tree, lines)
            let hover = HoverComputer.ComputeHover(
                content,
                LanguageServerTestHelpers.PositionOf(source, "StringBuilder"),
                compilation: compilation
            )
            Assert.NotNull(hover)
            Assert.Contains("class System.Text.StringBuilder", hover!!.Contents.ToString(), StringComparison.Ordinal)

            const completionSource = `package Demo
import System

func Use() {
    Console.
}
`
            let compTree = SyntaxTree.Parse(SourceText.From(completionSource, "Comp.gs"))
            let compCompilation = Compilation(resolver, compTree)
            let compLines = Enumerable
                .Range(0, completionSource.Length)
                .Where((i int32) -> completionSource[i] == '\n')
                .ToList()
            let compContent = DocumentContent(compTree, compLines)
            let dotPos = LanguageServerTestHelpers.PositionOf(completionSource, "Console.")
            let items = CompletionComputer.ComputeCompletions(
                compContent,
                Position(dotPos.Line, dotPos.Character + "Console.".Length),
                compilation: compCompilation
            )
            Assert.NotEmpty(items)
            Assert.Contains(items, (item CompletionItem) -> item.Label == "WriteLine")
        } finally {
            Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", previous)
        }
    }

    func PdbTargetMarker() int32 {
        return 42
    }
}
