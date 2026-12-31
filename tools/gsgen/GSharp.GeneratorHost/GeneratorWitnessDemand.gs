// <copyright file="GeneratorWitnessDemand.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.GeneratorHost

import Microsoft.CodeAnalysis
import System
import System.Collections.Concurrent
import System.IO
import System.Reflection.Metadata
import System.Reflection.PortableExecutable

internal shared class GeneratorWitnessDemand {
    private const MicrosoftExtensions string = "ADB9793829DDAE60"
    private const MicrosoftFramework string = "B03F5F7F11D50A3A"
    private const MicrosoftCore string = "CC7B13FFCD2DDD51"
    private const InvocationSyntax int32 = 1
    private const InvocationOperation int32 = 2
    private const OperationLookup int32 = 4
    private const InterceptorApi int32 = 8
    private let Scans ConcurrentDictionary[
        string,
        (Modified DateTime, Length int64, ModuleId Guid, References int32)
    ] = ConcurrentDictionary[string, (Modified DateTime, Length int64, ModuleId Guid, References int32)](
        if OperatingSystem.IsWindows() { StringComparer.OrdinalIgnoreCase } else { StringComparer.Ordinal }
    )

    internal func AllowsDeclarationsOnly(generator ISourceGenerator, path string) bool {
        try {
            let type = generator.GetGeneratorType()
            let name = type.Assembly.GetName()
            let token = name.GetPublicKeyToken()
            if token == nil ||
                !string.Equals(
                    type.Assembly.Location,
                    path,
                    if OperatingSystem.IsWindows() {
                        StringComparison.OrdinalIgnoreCase
                    } else {
                        StringComparison.Ordinal
                    }
                ) {
                return false
            }
            let pack = FrameworkPack(path)
            let accepted = AuditedReferences(pack, name.Name ?? "", Convert.ToHexString(token), type.FullName ?? "")
            return accepted >= 0 && HasOnlyAuditedReferences(path, accepted, type.Module.ModuleVersionId)
        } catch (ex Exception) when ex is IOException or
            BadImageFormatException or
            UnauthorizedAccessException or
            InvalidOperationException or
            ArgumentException or
            NotSupportedException or
            TypeLoadException {
            return false
        }
    }

    private func FrameworkPack(path string) string {
        let directory = FileInfo(path).Directory
        let dotnet = directory?.Parent
        let analyzers = dotnet?.Parent
        let pack = analyzers?.Parent?.Parent
        return if directory?.Name == "cs" &&
            dotnet?.Name == "dotnet" &&
            analyzers?.Name == "analyzers" &&
            pack?.Parent?.Name == "packs" {
            pack?.Name ?? ""
        } else {
            ""
        }
    }

    // Checked against the framework generator initialization and parser sources.
    // Regex/Interop also ship analyzers or syntax emitters with the listed references.
    // The metadata guard cannot see inlined SyntaxKind constants or what a generic
    // DescendantNodes walk inspects. An audited identity is necessary even with no matches.
    private func AuditedReferences(pack string, assembly string, token string, type string) int32 {
        if pack == "Microsoft.AspNetCore.App.Ref" {
            return if assembly == "Microsoft.AspNetCore.App.SourceGenerators" &&
                token == MicrosoftExtensions &&
                type == "Microsoft.AspNetCore.SourceGenerators.PublicProgramSourceGenerator" {
                0
            } else {
                -1
            }
        }
        if pack != "Microsoft.NETCore.App.Ref" {
            return -1
        }
        return switch assembly {
            case "Microsoft.Extensions.Logging.Generators" when token == MicrosoftExtensions &&
                type == "Microsoft.Extensions.Logging.Generators.LoggerMessageGenerator": 0
            case "Microsoft.Extensions.Options.SourceGeneration" when token == MicrosoftExtensions &&
                type == "Microsoft.Extensions.Options.Generators.OptionsValidatorGenerator": 0
            case "System.Text.Json.SourceGeneration" when token == MicrosoftCore &&
                type == "System.Text.Json.SourceGeneration.JsonSourceGenerator": 0
            case "System.Text.RegularExpressions.Generator" when token == MicrosoftFramework &&
                type == "System.Text.RegularExpressions.Generator.RegexGenerator":
            InvocationSyntax | InvocationOperation | OperationLookup
            case "Microsoft.Interop.JavaScript.JSImportGenerator" when token == MicrosoftFramework &&
                (
                    type is "Microsoft.Interop.JavaScript.JSImportGenerator" or
                        "Microsoft.Interop.JavaScript.JSExportGenerator"
                ):
            InvocationSyntax
            case "Microsoft.Interop.ComInterfaceGenerator" when token == MicrosoftFramework &&
                (
                    type is "Microsoft.Interop.ComClassGenerator" or
                        "Microsoft.Interop.ComInterfaceGenerator" or
                        "Microsoft.Interop.VtableIndexStubGenerator"
                ):
            InvocationSyntax | InvocationOperation
            default: -1
        }
    }

    internal func HasOnlyAuditedReferences(path string, accepted int32, loadedModule Guid? = nil) bool {
        try {
            let file = FileInfo(path)
            let modified = file.LastWriteTimeUtc
            let length = file.Length
            if Scans.TryGetValue(path, out var scan) && scan.Modified == modified && scan.Length == length {
                return (loadedModule == nil || loadedModule == scan.ModuleId) && (scan.References & ~accepted) == 0
            }
            using let stream = File.OpenRead(path)
            using let pe = PEReader(stream)
            let metadata = pe.GetMetadataReader()
            let moduleId = metadata.GetGuid(metadata.GetModuleDefinition().Mvid)
            var references = 0
            for handle in metadata.TypeReferences {
                let reference = metadata.GetTypeReference(handle)
                references |= switch metadata.GetString(reference.Name) {
                    case "InvocationExpressionSyntax": InvocationSyntax
                    case "IInvocationOperation": InvocationOperation
                    case "InterceptableLocation" or "InterceptsLocationAttribute": InterceptorApi
                    default: 0
                }
            }
            for handle in metadata.MemberReferences {
                let member = metadata.GetMemberReference(handle)
                references |= switch metadata.GetString(member.Name) {
                    case "GetOperation": OperationLookup
                    case "GetInterceptableLocation" or "GetInterceptsLocationAttributeSyntax": InterceptorApi
                    default: 0
                }
            }
            file.Refresh()
            if file.LastWriteTimeUtc != modified || file.Length != length {
                return false
            }
            Scans[path] = (modified, length, moduleId, references)
            return (loadedModule == nil || loadedModule == moduleId) && (references & ~accepted) == 0
        } catch (ex Exception) when ex is IOException or
            BadImageFormatException or
            UnauthorizedAccessException or
            InvalidOperationException or
            ArgumentException {
            return false
        }
    }
}
