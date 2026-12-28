// <copyright file="Program.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Repl

import System
import System.Collections.Generic
import System.Diagnostics.CodeAnalysis
import System.IO
import System.Linq
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Execution
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.IO
import GSharp.Core.CodeAnalysis
import GSharp.Repl.Engine
import GSharp.CommandLine

/// Entry point for the G# TUI REPL.
shared class Program {
    func Main(args []string) int32 {
        if args.Length == 0 {
            let envChoice = EngineChoiceFromEnvironment()
            if !IsValidEngineChoice(envChoice) {
                Console.Error.WriteLine(UnknownEngineMessage(envChoice))
                return 1
            }
            let envUi = UiChoiceFromEnvironment()
            if !TryParseUiChoice(envUi, out var defaultUi) {
                Console.Error.WriteLine(UnknownUiMessage(envUi))
                return 1
            }
            return RunInteractive(List[string](), List[string](), defaultUi)
        }
        let references = List[string]()
        let targetingPacks = List[string]()
        var scriptPath string? = nil
        var engineChoice string? = nil
        var uiChoice string? = nil
        for var i = 0; i < args.Length; i++ {
            let arg = args[i]
            if ReplOptions.Read(arg) is {} option {
                let entry = option.Entry
                var value = option.InlineValue ?? string.Empty
                if option.InlineValue == nil && entry.ValueKind != OptionValueKind.None {
                    if i + 1 >= args.Length {
                        Console.Error.WriteLine("$arg requires a value.")
                        return 1
                    }
                    value = args[(i += 1)]
                }
                switch entry.Name {
                    case "help" {
                        Console.WriteLine(ReplOptions.HelpText())
                        return 0
                    }
                    case "version" {
                        Console.WriteLine(ReplHost.GetVersion())
                        return 0
                    }
                    case "r" {
                        references.Add(value)
                    }
                    case "targetingpack" {
                        if string.IsNullOrWhiteSpace(value) {
                            Console.Error.WriteLine("/targetingpack requires a path: /targetingpack:<dir>.")
                            return 1
                        }
                        targetingPacks.Add(value)
                    }
                    case "engine" {
                        engineChoice = value
                    }
                    case "ui" {
                        uiChoice = value
                    }
                    default {
                        throw InvalidOperationException("The gsi option '${entry.Name}' has no handler in Main.")
                    }
                }
                continue
            }
            if scriptPath == nil && arg.EndsWith(".gs", StringComparison.OrdinalIgnoreCase) {
                scriptPath = arg
                continue
            }
            Console.Error.WriteLine("Unrecognized argument: $arg")
            return 1
        }
        engineChoice ??= EngineChoiceFromEnvironment()
        if !IsValidEngineChoice(engineChoice) {
            Console.Error.WriteLine(UnknownEngineMessage(engineChoice))
            return 1
        }
        uiChoice ??= UiChoiceFromEnvironment()
        if !TryParseUiChoice(uiChoice, out var selectedUi) {
            Console.Error.WriteLine(UnknownUiMessage(uiChoice))
            return 1
        }
        if !ReferenceResolver.TryValidateDriverReferencePaths(references, out var referenceError) {
            Console.Error.WriteLine(referenceError)
            return 1
        }
        if scriptPath == nil {
            return RunInteractive(references, targetingPacks, selectedUi)
        }
        if !File.Exists(scriptPath) {
            Console.Error.WriteLine("File not found: $scriptPath")
            return 1
        }
        return RunScript(scriptPath, references, targetingPacks)
    }

    /// Parses an interactive UI choice (`sharptui` default, or `spectre`).
    /// @param uiChoice The normalized UI choice, or `null` for the default.
    /// @param ui Receives the resolved UI backend when valid.
    /// @returns `true` when the choice is valid.
    internal func TryParseUiChoice(uiChoice string?, out ui ReplUiKind) bool {
        if string.IsNullOrEmpty(uiChoice) {
            ui = ReplUiKind.SharpTui
            return true
        }
        let normalized = uiChoice.Trim().ToLowerInvariant()
        if normalized == "sharptui" {
            ui = ReplUiKind.SharpTui
            return true
        }
        if normalized == "spectre" {
            ui = ReplUiKind.Spectre
            return true
        }
        ui = ReplUiKind.SharpTui
        return false
    }

    /// Builds the error line for an unknown UI choice, listing only valid values.
    /// @param uiChoice The rejected UI choice.
    /// @returns The error message.
    internal func UnknownUiMessage(
        uiChoice string?
    ) string -> "Unknown UI '$uiChoice'. Expected 'sharptui' or 'spectre'."

    /// Reads the `GSI_UI` environment variable as a normalized UI choice.
    /// @returns The lower-cased UI name, or `null` when unset or empty.
    internal func UiChoiceFromEnvironment() string? -> if Environment.GetEnvironmentVariable("GSI_UI") is {
        Length: > 0
    } env {
        env.ToLowerInvariant()
    } else {
        default(string?)
    }

    /// Decides whether an engine choice names a known interactive engine.
    /// ADR-0156 Phase 3c (#3176): the emitted submission-chaining engine is
    /// the only engine — the legacy tree-walking evaluator (and its
    /// `--engine evaluator` escape hatch) was deleted.
    /// @param engineChoice The normalized engine choice, or `null` for the default.
    /// @returns `true` when the choice is valid.
    internal func IsValidEngineChoice(engineChoice string?) bool -> engineChoice == nil || engineChoice == "emit"

    /// Builds the error line for an unknown engine choice, listing only valid values.
    /// @param engineChoice The rejected engine choice.
    /// @returns The error message.
    internal func UnknownEngineMessage(
        engineChoice string?
    ) string -> "Unknown engine '$engineChoice'. Expected 'emit'."

    /// Reads the `GSI_ENGINE` environment variable as a normalized engine choice.
    /// @returns The lower-cased engine name, or `null` when unset or empty.
    internal func EngineChoiceFromEnvironment() string? -> if Environment.GetEnvironmentVariable("GSI_ENGINE") is {
        Length: > 0
    } env {
        env.ToLowerInvariant()
    } else {
        default(string?)
    }

    /// ADR-0223 D4: gsi keeps the bundled runtime order of ADR-0207. The GSHARP_SDK_TOOLS_DIR folder
    /// comes before the folder beside gsi.
    /// @returns The folder, or `null` when the variable is not set.
    private func SdkToolsDirectory() string? -> Environment.GetEnvironmentVariable("GSHARP_SDK_TOOLS_DIR")

    /// Starts the interactive TUI on the emitted submission-chaining
    /// (cref:Engine.EmittedSessionEngine) (ADR-0156; the only
    /// interactive engine since Phase 3c deleted the tree-walking evaluator).
    private func RunInteractive(references List[string], targetingPacks List[string], uiKind ReplUiKind) int32 {
        if Console.IsInputRedirected || (uiKind == ReplUiKind.SharpTui && Console.IsOutputRedirected) {
            Console.Error.WriteLine("gsi requires an interactive terminal")
            return 1
        }
        let effectiveReferences = ReferenceResolver.ResolveDriverReferencePaths(references, SdkToolsDirectory())
        return ReplHost.Run(EmittedSessionEngine(effectiveReferences, targetingPacks), uiKind)
    }

    /// ADR-0156 Phase 1: script execution compiles with the real emitter into
    /// memory and runs in-process via (cref:EmittedProgramHost) instead
    /// of the tree-walking evaluator. The driver protocol is unchanged:
    /// diagnostics render to standard error, the program's output streams
    /// straight through, and its integer result is the exit code.
    private func RunScript(scriptPath string, references List[string], targetingPacks List[string]) int32 {
        let tree = SyntaxTree.Load(scriptPath)
        let effectiveReferences = ReferenceResolver.ResolveDriverReferencePaths(references, SdkToolsDirectory())
        let transitiveSiblings = ResolveTransitiveSiblingDependencies(references)
        let runtimeReferences = effectiveReferences
            .Concat(transitiveSiblings)
            .Where((path string) -> !IsReferenceOrCoreAssembly(path))
            .ToArray()
        using let resolver = if targetingPacks.Count > 0 || RequiresMetadataLoader(references) {
            ReferenceResolver.WithTargetingPackReferences(effectiveReferences, targetingPacks, transitiveSiblings)
        } else {
            ReferenceResolver.WithRuntimeReferences(effectiveReferences)
        }
        let compilation = Compilation(resolver, tree)
        var result EmittedProgramResult
        try {
            result = EmittedProgramHost.Run(compilation, runtimeReferences)
        } catch (ex Exception) when !(ex is OutOfMemoryException) && !(ex is StackOverflowException) {
            return ReportUnhandledException(ex)
        }
        if result.Diagnostics.Any() {
            Console.Error.WriteDiagnostics(result.Diagnostics)
        }
        if !result.Success {
            return 1
        }
        if result.UnhandledException != nil {
            // Mirror the CLR host's unhandled-exception protocol so gsi
            // and `dotnet exec` render crashes identically.
            Console.Error.WriteLine(EmittedProgramHost.FormatUnhandledException(result.UnhandledException!!))
            return EmittedProgramHost.UnhandledExceptionExitCode
        }
        return result.ExitCode
    }

    internal func ReportUnhandledException(ex Exception) int32 {
        Console.Error.WriteDiagnostics(
            []GSharp.Core.CodeAnalysis.Diagnostic{Compilation.CreateInternalErrorDiagnostic(ex)}
        )
        return 1
    }

    // CoreLib and reference assemblies cannot load into a collectible runtime AssemblyLoadContext, so
    // scripts supplying them must bind through MetadataLoadContext even without /targetingpack:.
    private func RequiresMetadataLoader(references IReadOnlyList[string]) bool {
        for path in references {
            if IsReferenceOrCoreAssembly(path) {
                return true
            }
        }
        return false
    }

    private func IsReferenceOrCoreAssembly(path string) bool {
        if string.IsNullOrWhiteSpace(path) || !File.Exists(path) {
            return false
        }
        try {
            using let stream = File.OpenRead(path)
            using let pe = PEReader(stream)
            if !pe.HasMetadata {
                return false
            }
            let reader = pe.GetMetadataReader()
            if !reader.IsAssembly {
                return false
            }
            let asmName = reader.GetString(reader.GetAssemblyDefinition().Name)
            if string.Equals(asmName, "System.Private.CoreLib", StringComparison.OrdinalIgnoreCase) {
                return true
            }
            for handle in reader.GetAssemblyDefinition().GetCustomAttributes() {
                let attr = reader.GetCustomAttribute(handle)
                var ns = string.Empty
                var typeName = string.Empty
                if attr.Constructor.Kind == HandleKind.MemberReference {
                    let member = reader.GetMemberReference(cast[MemberReferenceHandle](attr.Constructor))
                    if member.Parent.Kind == HandleKind.TypeReference {
                        let typeRef = reader.GetTypeReference(cast[TypeReferenceHandle](member.Parent))
                        ns = reader.GetString(typeRef.Namespace)
                        typeName = reader.GetString(typeRef.Name)
                    }
                }
                if ns == "System.Runtime.CompilerServices" && typeName == "ReferenceAssemblyAttribute" {
                    return true
                }
            }
        } catch (IOException) {
            /* An unreadable image cannot be classified as a reference or core assembly. */
        } catch (BadImageFormatException) {
            /* An unreadable image cannot be classified as a reference or core assembly. */
        } catch (UnauthorizedAccessException) {
            /* An unreadable image cannot be classified as a reference or core assembly. */
        }
        return false
    }

    // Probes sibling directories of explicit /r: assemblies for transitive metadata dependencies
    // (including reference-assembly dependencies) independently of runtime-loadable filtering (#6371).
    private func ResolveTransitiveSiblingDependencies(references IReadOnlyList[string]) IReadOnlyList[string] {
        if references.Count == 0 {
            return Array.Empty[string]()
        }
        let knownNames = HashSet[string](StringComparer.OrdinalIgnoreCase)
        let probeDirs = List[string]()
        let seenDirs = HashSet[string](StringComparer.OrdinalIgnoreCase)
        let queue = Queue[string]()
        let visitedPaths = HashSet[string](StringComparer.OrdinalIgnoreCase)
        for path in references {
            if string.IsNullOrWhiteSpace(path) || !File.Exists(path) {
                continue
            }
            let fullPath = Path.GetFullPath(path)
            let fileName = Path.GetFileNameWithoutExtension(fullPath)
            if !string.IsNullOrEmpty(fileName) {
                knownNames.Add(fileName)
            }
            if visitedPaths.Add(fullPath) {
                queue.Enqueue(fullPath)
            }
            let dir = Path.GetDirectoryName(fullPath)
            if !string.IsNullOrEmpty(dir) && seenDirs.Add(dir) {
                probeDirs.Add(dir)
            }
        }
        let siblings = List[string]()
        while queue.Count > 0 {
            let current = queue.Dequeue()
            try {
                using let stream = File.OpenRead(current)
                using let pe = PEReader(stream)
                if !pe.HasMetadata {
                    continue
                }
                let reader = pe.GetMetadataReader()
                for refHandle in reader.AssemblyReferences {
                    let refName = reader.GetString(reader.GetAssemblyReference(refHandle).Name)
                    if string.IsNullOrEmpty(refName) || knownNames.Contains(refName) {
                        continue
                    }
                    for dir in probeDirs {
                        let candidate = Path.Combine(dir, refName + ".dll")
                        if File.Exists(candidate) {
                            let fullCandidate = Path.GetFullPath(candidate)
                            knownNames.Add(refName)
                            if visitedPaths.Add(fullCandidate) {
                                siblings.Add(fullCandidate)
                                queue.Enqueue(fullCandidate)
                            }
                            break
                        }
                    }
                }
            } catch (IOException) {
                /* An unreadable sibling cannot contribute transitive assembly references. */
            } catch (BadImageFormatException) {
                /* An unreadable sibling cannot contribute transitive assembly references. */
            } catch (UnauthorizedAccessException) {
                /* An unreadable sibling cannot contribute transitive assembly references. */
            }
        }
        return siblings
    }
}
