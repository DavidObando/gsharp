---
title: "Code analyzers"
sidebar_position: 4
draft: false
description: "Use code analyzers in G# projects or write and test an analyzer of your own."
---

# Code analyzers

G# has a code-analyzer system modeled closely on Roslyn analyzers in C#: small, focused rules that inspect your code during compilation and report extra diagnostics — warnings for risky patterns, project conventions, API misuse, and anything else a plain compile can't check. Analyzers run inside `gsc` during a build and inside the language server while you type, so the same rule that fails your CI build also squiggles in your editor.

If you have written a Roslyn analyzer before, everything here will feel familiar: the G# analyzer API deliberately mirrors Roslyn's shape, down to the type and method names.

## Roslyn analyzer packages

A normal Roslyn `DiagnosticAnalyzer` cannot inspect G# syntax because it runs against the Roslyn C# semantic model. The SDK still resolves those packages so their source generators can run, but it does not execute analyzer rules against `.gs` source. A build reports this limitation once with an informational message. Set `<GsharpSuppressRoslynAnalyzerNotice>true</GsharpSuppressRoslynAnalyzerNotice>` to hide it.

The [Roslyn analyzer rules](./roslyn-analyzer-rules.md) page lists the .NET code-analysis (`CA*`) and `xunit.analyzers` rules at a pinned upstream version. It shows how each rule is built and whether a G# equivalent could exist. No rule from those packages is supported yet.

G# natively enforces `ExperimentalAttribute` use sites and the build-time trim/AOT attributes `RequiresUnreferencedCode`, `RequiresDynamicCode`, and `RequiresAssemblyFiles`. These diagnostics use the normal `<NoWarn>`, `.editorconfig`, and scoped-suppression controls.

Member checks include the selected property, indexer, or event accessor. Unused accessors do not add requirements. Attribute messages remain literal text, including braces.

A matching caller annotation suppresses the diagnostic inside nested functions and declaration signatures. Assembly and module `UnconditionalSuppressMessage` annotations require a matching `Scope` (`member` or `type`) and documentation-ID `Target`. They do not suppress unrelated callers.

### Built-in .NET code-analysis rules

The SDK includes G#-native versions of selected [.NET code-analysis rules](https://learn.microsoft.com/dotnet/fundamentals/code-analysis/quality-rules/), because the Roslyn NetAnalyzers package can't inspect G# source. Turn them on with one property:

```xml
<PropertyGroup>
  <GsharpEnableNetAnalyzers>true</GsharpEnableNetAnalyzers>
</PropertyGroup>
```

C#'s `EnableNETAnalyzers` property doesn't select them.

| Rule | Reports | Default severity |
| --- | --- | --- |
| [CA1018](https://learn.microsoft.com/dotnet/fundamentals/code-analysis/quality-rules/ca1018) | A non-abstract class that derives directly from `System.Attribute` and has no `@AttributeUsage`. | Info |

Each rule keeps its upstream ID, title, message and default severity. Configure it like any other analyzer rule, for example `dotnet_diagnostic.CA1018.severity = warning` in `.editorconfig`, or suppress one site with `@SuppressDiagnostic("CA1018")`. As upstream does, CA1018 reports at the class name and ignores a class that derives from another attribute class, because that class inherits its base's usage.

### Built-in xUnit rules

The SDK includes G#-native versions of selected [xunit.analyzers](https://xunit.net/xunit.analyzers/rules/) rules, because the Roslyn package can't inspect G# source. Turn them on with one property:

```xml
<PropertyGroup>
  <GsharpEnableXunitAnalyzers>true</GsharpEnableXunitAnalyzers>
</PropertyGroup>
```

| Rule | Reports | Default severity |
| --- | --- | --- |
| [xUnit1001](https://xunit.net/xunit.analyzers/rules/xUnit1001) | A function with parameters annotated with exactly `@Fact`. Use `@Theory`, or remove the parameters. | Error |

Each rule keeps its upstream ID, title, message and default severity. Configure it like any other analyzer rule, for example `dotnet_diagnostic.xUnit1001.severity = warning` in `.editorconfig`, or suppress one site with `@SuppressDiagnostic("xUnit1001")`. As in C#, `<NoWarn>` doesn't hide a rule whose severity is error. The rules match attributes by full name, so xUnit v2 (`xunit.core`) and v3 (`xunit.v3.core`) behave the same. As upstream does, xUnit1001 ignores attributes derived from `FactAttribute`, such as `@Theory` or a custom fact attribute.

Limitations of the built-in .NET and xUnit rules:

- There are no code fixes.
- CA1018 doesn't analyze generated (`.g.gs`) files; xUnit1001 does, as upstream does.
- Abstract and interface functions aren't analyzed, because the analyzer driver visits only functions that have a body.
- CA1018 registers one symbol action for types and does no body, syntax or operation work: it runs once per declared type and reads only its base class and attributes.
- xUnit1001 registers one symbol action for functions and does no body, syntax or operation work: it runs once per declared function and reads only its parameter count and attributes.

## Using analyzers in a project

Analyzers ship as ordinary .NET assemblies. Wire one into a `.gsproj` with the `GsharpCodeAnalyzer` item:

```xml
<Project Sdk="Gsharp.NET.Sdk/0.6.174">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
  </PropertyGroup>
  <ItemGroup>
    <!-- A prebuilt analyzer assembly -->
    <GsharpCodeAnalyzer Include="analyzers/MyAnalyzers.dll" />
  </ItemGroup>
</Project>
```

When the analyzer lives in a sibling project of the same solution, reference it as an analyzer-only project reference — the analyzer runs against your code but is not linked into your output:

```xml
<ItemGroup>
  <ProjectReference Include="../MyAnalyzers/MyAnalyzers.gsproj"
                    OutputItemType="GsharpCodeAnalyzer"
                    ReferenceOutputAssembly="false" />
</ItemGroup>
```

During the build, the SDK forwards each analyzer to `gsc`, and analyzer diagnostics surface as regular MSBuild warnings and errors with file and line information:

```text
src/emitter.gs(41,16): warning MY0001: Read 'RawTable' through GetCachedValue instead of indexing directly
```

The language server picks up the same analyzer set after a build, so analyzer diagnostics also appear live in VS Code and Visual Studio. Analyzers in the editor run under a time budget — a rule that takes too long is switched off for the session rather than slowing down typing.

### Configuring severities

Analyzer diagnostics respect the same severity controls as compiler diagnostics:

- `<NoWarn>MY0001</NoWarn>` suppresses a rule.
- `<TreatWarningsAsErrors>true</TreatWarningsAsErrors>` and `<WarningsAsErrors>MY0001</WarningsAsErrors>` promote rules to errors.
- `.editorconfig` entries configure individual rules, using the same keys as .NET:

```ini
[*.gs]
dotnet_diagnostic.MY0001.severity = error
dotnet_diagnostic.MY0002.severity = suggestion
dotnet_diagnostic.MY0003.severity = none
```

Valid severities are `error`, `warning`, `suggestion` (rendered as an informational message), `silent` (kept for tooling but not shown), and `none` (fully disabled). Standard editorconfig layering applies: files closer to the source override files above them, and `root = true` stops the upward search. Sections apply when they can match `.gs` files — `[*]`, `[*.gs]`, and brace lists like `[*.{cs,gs}]`.

The language server reads these settings from the build's response file, so after a build the editor shows compiler and analyzer diagnostics with the same severities as the command line. The editor shows each compiler diagnostic with its GS ID, the ID that these settings use.

To suppress a rule in one declaration or block, annotate it with `@SuppressDiagnostic("MY0001")`. `[SuppressMessage]` and `GlobalSuppressions` targets also suppress it, as described below.

### Command-line usage

When driving `gsc` directly, pass analyzers and severity overrides yourself:

```bash
gsc src/*.gs /out:bin/app.dll \
    /gsanalyzer:analyzers/MyAnalyzers.dll \
    /gsdiag:MY0001=error /gsdiag:MY0002=none
```

- `/gsanalyzer:<file>` (repeatable) loads an analyzer assembly.
- `/gsdiag:<ID>=<none|hidden|info|warning|error>` overrides one rule's severity. Several entries can be combined with `,` or `;`.
- `/nowarn:` and `/warnaserror` work on analyzer IDs exactly as they do on compiler diagnostics.

Note that `/gsanalyzer:` is distinct from `/analyzer:`, which loads Roslyn *source generators* for the generator host.

### Running analyzers in process

Library hosts that check a `Compilation` in memory (without invoking `gsc`) can run a project's configured analyzers with build-equivalent severity settings through `CompilationWithAnalyzers`, `DiagnosticSeverityOptions`, `ProjectAnalyzerConfiguration`, and `AnalyzerAssemblyLoader`:

```gsharp
// hide-start
import System.Threading
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Compilation

func CheckProject(compilation Compilation, rspPath string, cancellationToken CancellationToken) {
// hide-end
using let loader = AnalyzerAssemblyLoader()
let config = ProjectAnalyzerConfiguration.FromResponseFile(rspPath)
let withAnalyzers = CompilationWithAnalyzers.FromProjectConfiguration(
    compilation,
    config,
    out var hostDiagnostics,
    loader: loader
)
let analyzerDiagnostics = withAnalyzers.GetAnalyzerDiagnostics(cancellationToken)
let allDiagnostics = withAnalyzers.GetAllDiagnostics(cancellationToken)
// hide-next-line
}
```

Hosts without a `.rsp` file can build severity options directly with `DiagnosticSeverityOptions.FromEditorConfig(projectDir)` and `.WithTreatWarningsAsErrors(...)`, `.WithNoWarn(...)`, `.WithWarningsAsErrors(...)`, `.WithWarningsNotAsErrors(...)`, and `.WithDiagnosticOption(...)`, then bind analyzers with `compilation.WithAnalyzers(analyzers, CompilationWithAnalyzersOptions(severityOptions: severity))`.

### Suppressing in source

`@SuppressDiagnostic("MY0001")` suppresses a rule inside the annotated declaration or block. `SuppressMessage` from `System.Diagnostics.CodeAnalysis` also suppresses analyzer diagnostics, with the same rules as in C#:

```gsharp
import System.Diagnostics.CodeAnalysis

@assembly:SuppressMessage("Naming", "MY0001", Scope = "member", Target = "~M:App.Legacy_Name")

@SuppressMessage("Naming", "MY0002:Rule title")
class Widget {
    // MY0002 is suppressed in every member of Widget.
}
```

- On a declaration, it suppresses the rule in that declaration, including nested members. `Scope` and `Target` are not read.
- As an `@assembly:` or `@module:` annotation, it suppresses the rule in the whole compilation when it has no `Target` and no `Scope` (or `Scope = "module"`). With `Scope = "type"` or `"member"`, it suppresses the rule in the declaration whose documentation ID is the `Target` (with or without a leading `~`). With `Scope = "namespaceanddescendants"`, it suppresses the rule in the package that `Target` names (`~N:App`) and in its subpackages.
- The `checkId` matches up to the first `:`, and the category is not compared. `Scope = "namespace"`, `"resource"`, unknown scopes, and targets that name no declaration suppress nothing, and no diagnostic reports them.
- `Target` must be a documentation ID. The legacy FxCop format (such as `App.Widget.#Run(System.String)`) is not supported.
- It applies to analyzer diagnostics only. Compiler `GS` diagnostics need `@SuppressDiagnostic`.
- `UnconditionalSuppressMessage` does not suppress analyzer diagnostics. It applies only to the trim, AOT and single-file use-site warnings described above.

`AnalyzerAssemblyLoader` caches each loaded analyzer assembly's collectible `AssemblyLoadContext` and discovered type metadata by canonical path, file size, and UTC last-write timestamp, while creating isolated analyzer instances per load. Repeated in-process runs reuse the warm load context without locking the on-disk DLL; when an analyzer assembly is rebuilt, the stale context is unloaded automatically. Call `Clear()` or `Dispose()` to unload cached contexts.

### When an analyzer misbehaves

The compiler contains a faulty analyzer rather than failing your build:

- An analyzer that throws is disabled for the rest of the compilation, with a `GS9300` warning naming it.
- An assembly that fails to load, or contains no analyzers, produces a `GS9301` error.
- A diagnostic an analyzer did not declare up front is suppressed with a `GS9304` warning.

The full list of host diagnostics is in the [diagnostics reference](../ref/diagnostics.md).

## Writing an analyzer

An analyzer is a class deriving from `GSharpDiagnosticAnalyzer`, marked with the `@GSharpDiagnosticAnalyzer` attribute, in an assembly that references `GSharp.Core`. It declares the diagnostics it can produce and registers callbacks for the program elements it wants to inspect.

Here is a complete analyzer that flags index reads of anything named `RawTable`, unless the read happens inside the sanctioned `GetCachedValue` helper:

```gsharp
package MyAnalyzers

import System.Collections.Immutable
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Analyzers

@GSharpDiagnosticAnalyzer
class RawTableReadAnalyzer : GSharpDiagnosticAnalyzer {
    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(RawTableReadAnalyzer.Rule)

    override func Initialize(context AnalysisContext) {
        context.ConfigureGeneratedCodeAnalysis(GeneratedCodeAnalysisFlags.None)
        context.EnableConcurrentExecution()
        context.RegisterSyntaxNodeAction(AnalyzeIndexRead, SyntaxKind.IndexExpression)
    }

    shared {
        private let Rule DiagnosticDescriptor = DiagnosticDescriptor(
            "MY0001",
            "Index reads should go through the cache helper",
            "Read '{0}' through GetCachedValue instead of indexing directly",
            "MyAnalyzers.Correctness",
            DiagnosticSeverity.Warning,
            isEnabledByDefault: true)

        private func AnalyzeIndexRead(context SyntaxNodeAnalysisContext) {
            let access = cast[IndexExpressionSyntax](context.Node)
            if access.Target.GetLastToken().Text == "RawTable" && !IsInsideCacheHelper(access) {
                context.ReportDiagnostic(Diagnostic.Create(RawTableReadAnalyzer.Rule, access.Location, "RawTable"))
            }
        }

        private func IsInsideCacheHelper(node SyntaxNode) bool {
            let enclosing = node.FirstAncestorOrSelf[FunctionDeclarationSyntax]()
            let name = enclosing?.Identifier.Text
            return name == "GetCachedValue"
        }
    }
}
```

The pieces:

- **`DiagnosticDescriptor`** describes a rule: a stable ID, a short title, a `string.Format`-style message template, a category, the default severity, and whether it is on by default. Pick an ID prefix unique to your analyzer package (`MY0001` above) so severity configuration and suppressions stay unambiguous.
- **`SupportedDiagnostics`** lists every rule the analyzer can produce. Reporting an undeclared ID is suppressed at runtime.
- **`Initialize`** registers the callbacks. It runs once per analysis. This analyzer subscribes to every `IndexExpression` node; the callback then checks the indexed target's name and walks up with `FirstAncestorOrSelf` to exempt the helper function.
- **`ReportDiagnostic`** files a diagnostic, usually created with `Diagnostic.Create(rule, location, args…)`. Every syntax node exposes its `Location`.

Analyzers can be written in G# (as above) or in C# against the same `GSharp.Core` API — both compile to ordinary .NET assemblies the host can load.

### What you can register for

`AnalysisContext` mirrors the Roslyn registration surface:

| Registration | Callback receives | Use it for |
|---|---|---|
| `RegisterSyntaxNodeAction(action, kinds…)` | `SyntaxNodeAnalysisContext` — the node, its `SemanticModel`, the compilation | Shape-based rules over specific `SyntaxKind`s |
| `RegisterSymbolAction(action, kinds…)` | `SymbolAnalysisContext` — a declared `Symbol` | Declaration-level rules (fields, properties, functions, types) |
| `RegisterBoundNodeAction(action, kinds…)` | `BoundNodeAnalysisContext` — a `BoundNode` from the bound tree | Semantic rules over resolved operations (calls, conversions, operators); the counterpart of Roslyn operation actions |
| `RegisterSyntaxTreeAction(action)` | `SyntaxTreeAnalysisContext` | Whole-file rules that only need syntax |
| `RegisterSemanticModelAction(action)` | `SemanticModelAnalysisContext` | Whole-file rules that need binding results |
| `RegisterCompilationStartAction` / `RegisterCompilationAction` | compilation-level contexts | Sharing state across callbacks, end-of-compilation summaries |

Two shims exist for familiarity: `EnableConcurrentExecution()` (currently a no-op — execution is sequential) and `ConfigureGeneratedCodeAnalysis(flags)`, which controls whether the analyzer sees generated (`.g.gs`) files.

### Working with syntax

Syntax trees expose the navigation helpers you would expect: every `SyntaxNode` has `Kind`, `Parent`, `Location`, `GetChildren()`, `Ancestors()`, `DescendantNodes()`, `FirstAncestorOrSelf[T]()`, and `GetLastToken()`. Pattern-match on the concrete node types (`IndexExpressionSyntax`, `AccessorExpressionSyntax`, `FunctionDeclarationSyntax`, …) to read structured members like `Target`, `LeftPart`/`RightPart`, or `Identifier`.

A useful difference from C#: writes to an indexed or member target parse as their own node kinds (`MemberIndexAssignmentExpression`, `CompoundIndexAssignmentExpression`, `MemberFieldAssignmentExpression`), so a rule about *reads* usually needs no assignment-target special-casing — check `node.Parent.Kind` when you do need to tell writes apart.

### Working with semantics

`SyntaxNodeAnalysisContext.SemanticModel` answers semantic questions about the node's file:

- `GetDeclaredSymbol(node)` — the symbol a declaration introduces.
- `GetSymbolInfo(node).Symbol` — the symbol an expression refers to (the invoked function of a call, the variable of a name, …).
- `GetTypeInfo(node).Type` — an expression's type.

Symbols carry the members analyzers lean on: `Name`, `Kind`, `ContainingType`, `ContainingNamespace` (the package name), `Locations`/`Location`, `DeclaringSyntaxNodes`, `ToDisplayString(DisplayFormat.FullyQualified)` for stable name comparisons, and on types `ConstructedFrom`, `ConstructedTypeArguments`, `IsValueType`, and `GetMembers()`. Use `SymbolEqualityComparer.Default` for symbol identity in sets and dictionaries.

Bound-node actions receive nodes from the compiler's bound tree — the semantic view of expressions and statements. `BoundNode.Syntax` links back to source for locations, `BoundExpression.Type` gives the resolved type, and `ConstantValue` exposes compile-time constants. Bound-node *kinds* are stable across releases; member shapes may evolve with the language.

## Testing an analyzer

The `GSharp.CodeAnalysis.Analyzers.Testing` library verifies analyzers against annotated source. Mark each expected diagnostic with `[|…|]` and hand the source to the verifier:

```csharp
using GSharp.CodeAnalysis.Analyzers.Testing;

[Fact]
public void FlagsRawTableReadsOutsideTheHelper()
{
    GSharpAnalyzerVerifier<RawTableReadAnalyzer>.VerifyAnalyzer(
        """
        package App

        class Table {
            var RawTable []int32 = []int32{1, 2, 3}

            func GetCachedValue(i int32) int32 {
                return this.RawTable[i]
            }

            func Leak(i int32) int32 {
                return this.[|RawTable[i]|]
            }
        }
        """,
        "MY0001");
}
```

The marker wraps the exact node the analyzer reports — here the index expression `RawTable[i]`, which in G# is a narrower node than the full `this.RawTable[i]` chain.

The verifier compiles the G# source, runs the analyzer through the real driver, and asserts the produced diagnostic IDs (in order) and their exact line and column against the markers. A test with no IDs asserts the analyzer stays silent. Mismatches fail with the full diagnostic list and the source, so broken expectations are easy to read.

## Migrating a Roslyn analyzer

If you are porting a C# project that ships Roslyn analyzers, [cs2gs](./cs2gs.md) has a dedicated analyzer translation mode. It recognizes analyzer projects automatically and rewrites `Microsoft.CodeAnalysis` usage to the G# analyzer API — attribute, base type, contexts, `SyntaxKind` values, node and symbol members, and the common idioms (`GetLocation()` becomes `.Location`, operation actions become bound-node actions, and so on). Because the two APIs share their shape, most analyzers translate mechanically.

Where C# and G# genuinely differ in syntax shape, the translator adapts the detection logic and flags the site with a `CS2GS-ANALYZER-SHAPE` warning so you can review it; anything it cannot map is reported loudly rather than translated wrong. Test suites come along too: marked test snippets are translated with their `[|…|]` markers re-placed, and unplaceable markers are called out for manual review.
