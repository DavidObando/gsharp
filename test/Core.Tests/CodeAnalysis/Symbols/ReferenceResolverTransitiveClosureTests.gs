// <copyright file="ReferenceResolverTransitiveClosureTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Emit
import Xunit
import GSharpCompilation = GSharp.Core.CodeAnalysis.Compilation.Compilation
import GSharpDiagnostic = GSharp.Core.CodeAnalysis.Diagnostic
import GSharpSyntaxTree = GSharp.Core.CodeAnalysis.Syntax.SyntaxTree

/// Tests for issue #340: when the supplied `/r:` reference set is missing a
/// transitive dependency of a referenced assembly, the
/// (cref:ReferenceResolver) must degrade gracefully — never throwing an
/// unhandled exception out of construction or member enumeration — and surface
/// the missing assembly so a diagnostic can be emitted.
open class ReferenceResolverTransitiveClosureTests : IDisposable {
    private let scratchDir string

    /// Initializes a new instance of the
    /// (cref:ReferenceResolverTransitiveClosureTests) class, creating an
    /// isolated scratch directory next to the test binaries to hold the two
    /// synthesized assemblies.
    init() {
        scratchDir = Path.Combine(AppContext.BaseDirectory, "gs340-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(scratchDir)
    }

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    func Dispose() {
        try {
            if Directory.Exists(scratchDir) {
                Directory.Delete(scratchDir, recursive: true)
            }
        } catch (IOException) {
            /* Failure to remove the scratch directory must not replace the test result. */
        } catch (UnauthorizedAccessException) {
            /* Keep the test result if permissions prevent removing its files. */
        }
        GC.SuppressFinalize(this)
    }

    @Fact
    func WithReferences_MissingTransitiveDependency_DoesNotThrow_AndIsReported() {
        let (libPath, _) = BuildLibraryWithMissingDependency()
        // Supplying only the library (and the host BCL fallback) — but NOT the
        // dependency it references — must not throw out of construction.
        let resolver = ReferenceResolver.WithReferences([]string{libPath})
        // The directly referenced type still resolves from the supplied set.
        Assert.True(resolver.TryResolveType("Lib.Widget", out var widget))
        Assert.NotNull(widget)
        // The missing transitive dependency is reported by name so a diagnostic
        // can be raised for an under-referenced project.
        Assert.Contains("DepAsmB", resolver.MissingTransitiveReferences)
    }

    @Fact
    func OverloadResolution_SkipsMember_WhoseSignatureNeedsMissingAssembly() {
        let (libPath, _) = BuildLibraryWithMissingDependency()
        let resolver = ReferenceResolver.WithReferences([]string{libPath})
        Assert.True(resolver.TryResolveType("Lib.Widget", out var widget))
        // M(Dep.Marker) references the omitted assembly; reflecting over its
        // parameter throws a load failure. Overload resolution must treat the
        // member as simply not applicable rather than letting the exception
        // escape (issue #340 / #321 per-member tolerance).
        let candidate MethodInfo? = widget.GetMethod("M", BindingFlags.Public | BindingFlags.Static)
        Assert.NotNull(candidate)
        let result = ClrOverloadResolution.Resolve([]MethodInfo{candidate!!}, Array.Empty[Type]())
        Assert.Equal(ClrOverloadResolution.ResolutionOutcome.NoneApplicable, result.Outcome)
    }

    @Fact
    func Issue6425_HostFallbackUnreferencedType_InGenericExtensionCall_DoesNotThrow_AndReportsGS0647() {
        let bclRefs = ReferenceResolver
            .HostTrustedPlatformAssemblyPaths()
            .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
            .ToArray()
        let depPath = Path.Combine(scratchDir, "HostFallbackDep6425.dll")
        let depComp = CSharpCompilation.Create(
            "HostFallbackDep6425",
            []Microsoft
                .CodeAnalysis
                .SyntaxTree{CSharpSyntaxTree.ParseText(`[assembly: System.Reflection.AssemblyVersion("3.1.0.0")]
namespace FallbackDep {
    public struct SyntaxToken { public int Kind; }
}`)},
            bclRefs,
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        {
            using let stream = File.Create(depPath)
            let emitted = depComp.Emit(stream)
            Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
        }
        let refPath = Path.Combine(scratchDir, "DirectHostFallback6425.dll")
        let refComp = CSharpCompilation.Create(
            "DirectHostFallback6425",
            []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(`using FallbackDep;
namespace DirectFallback {
    public sealed class Holder {
        public static Holder Default => new Holder();
        public SyntaxToken GetToken() => default;
    }
    public static class HolderExtensions {
        public static T Echo<T>(this T value) => value;
    }
}`)},
            bclRefs.Append(MetadataReference.CreateFromFile(depPath)),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        {
            using let stream = File.Create(refPath)
            let emitted = refComp.Emit(stream)
            Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
        }
        // Supply depPath only as a host-fallback path (not an explicit reference),
        // modeling a host process whose TPA happens to contain the unreferenced dependency.
        let hostPaths = List[string](ReferenceResolver.HostTrustedPlatformAssemblyPaths()){depPath}
        using let resolver = ReferenceResolver.WithReferences([]string{refPath}, hostPaths)
        let source = `package Repro

import DirectFallback

public shared class Probe {
    public func Run() object {
        let t = Holder.Default.GetToken()
        return t.Echo()
    }
}
`
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "HostFallbackRepro.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let missing = Assert.Single(diagnostics, (d GSharpDiagnostic) -> d.Id == "GS0647")
        Assert.Equal(7, missing.Location.StartLine)
        Assert.Contains("SyntaxToken", missing.Message, StringComparison.Ordinal)
        Assert.Contains("HostFallbackDep6425", missing.Message, StringComparison.Ordinal)
    }

    @Fact
    func Issue6425_HostRuntimeFrameworkProvenance_ExcludesThirdPartySystemPrefixedPackage() {
        let runtimeDir = Path.TrimEndingDirectorySeparator(
            Path.GetFullPath(Path.GetDirectoryName(typeof(object).Assembly.Location)!!)
        ) +
            Path.DirectorySeparatorChar
        let thirdPartyPath = Path.Combine(
            scratchDir,
            "packages",
            "system.reactive",
            "6.0.0",
            "lib",
            "net10.0",
            "System.Reactive.dll"
        )
        Assert.False(ReferenceResolver.IsHostRuntimeFrameworkAssemblyPath(thirdPartyPath, runtimeDir))
        Assert.True(ReferenceResolver.IsHostRuntimeFrameworkAssemblyPath(typeof(Console).Assembly.Location, runtimeDir))
        // Self-contained host (runtime directory coincides with app directory, outside shared/packs):
        // genuine framework-signed BCL assemblies remain allowed while unsigned third-party System.* DLLs stay excluded.
        let selfContainedDir = Path.Combine(scratchDir, "self-contained-host")
        Directory.CreateDirectory(selfContainedDir)
        let selfContainedPrefix = Path.TrimEndingDirectorySeparator(Path.GetFullPath(selfContainedDir)) +
            Path.DirectorySeparatorChar
        let coreLibCopy = Path.Combine(selfContainedDir, "System.Private.CoreLib.dll")
        let consoleCopy = Path.Combine(selfContainedDir, "System.Console.dll")
        File.Copy(typeof(object).Assembly.Location, coreLibCopy)
        File.Copy(typeof(Console).Assembly.Location, consoleCopy)
        let thirdPartySysCopy = Path.Combine(selfContainedDir, "System.Reactive.dll")
        let thirdPartyComp = CSharpCompilation.Create(
            "System.Reactive",
            []Microsoft
                .CodeAnalysis
                .SyntaxTree{CSharpSyntaxTree.ParseText("namespace System.Reactive { public class Dummy {} }")},
            ReferenceResolver
                .HostTrustedPlatformAssemblyPaths()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        {
            using let stream = File.Create(thirdPartySysCopy)
            let emitted = thirdPartyComp.Emit(stream)
            Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
        }
        Assert.True(
            ReferenceResolver.IsHostRuntimeFrameworkAssemblyPath(
                coreLibCopy,
                selfContainedPrefix,
                runtimeIsSeparateFromApp: false
            )
        )
        Assert.True(
            ReferenceResolver.IsHostRuntimeFrameworkAssemblyPath(
                consoleCopy,
                selfContainedPrefix,
                runtimeIsSeparateFromApp: false
            )
        )
        Assert.False(
            ReferenceResolver.IsHostRuntimeFrameworkAssemblyPath(
                thirdPartySysCopy,
                selfContainedPrefix,
                runtimeIsSeparateFromApp: false
            )
        )
        // Arbitrary paths with a `shared` or `packs` segment must NOT be misclassified as .NET framework packs.
        let arbitrarySharedPath = Path.Combine(scratchDir, "shared", "my-app", "System.Reactive.dll")
        let arbitraryPacksPath = Path.Combine(scratchDir, "packs", "my-app", "1.0.0", "System.Reactive.dll")
        Assert.False(ReferenceResolver.IsHostRuntimeFrameworkAssemblyPath(arbitrarySharedPath, runtimeDir))
        Assert.False(ReferenceResolver.IsHostRuntimeFrameworkAssemblyPath(arbitraryPacksPath, runtimeDir))
        // Self-contained bundled Microsoft.* framework assemblies (e.g. Microsoft.CSharp.dll) remain allowed
        // and visible in WithReferences, while third-party/SDK Microsoft.* packages (e.g. Microsoft.CodeAnalysis.dll)
        // stay excluded.
        let realRuntimeDir = Path.GetDirectoryName(typeof(object).Assembly.Location)!!
        let realMsCSharpPath = Path.Combine(realRuntimeDir, "Microsoft.CSharp.dll")
        Assert.True(File.Exists(realMsCSharpPath))
        let msCSharpCopy = Path.Combine(selfContainedDir, "Microsoft.CSharp.dll")
        File.Copy(realMsCSharpPath, msCSharpCopy)
        let mscorlibCopy = Path.Combine(selfContainedDir, "mscorlib.dll")
        File.Copy(Path.Combine(realRuntimeDir, "mscorlib.dll"), mscorlibCopy)
        let sysRuntimeCopy = Path.Combine(selfContainedDir, "System.Runtime.dll")
        File.Copy(Path.Combine(realRuntimeDir, "System.Runtime.dll"), sysRuntimeCopy)
        let roslynCopy = Path.Combine(selfContainedDir, "Microsoft.CodeAnalysis.dll")
        File.Copy(typeof(Microsoft.CodeAnalysis.Compilation).Assembly.Location, roslynCopy)
        Assert.True(
            ReferenceResolver.IsHostRuntimeFrameworkAssemblyPath(
                msCSharpCopy,
                selfContainedPrefix,
                runtimeIsSeparateFromApp: false
            )
        )
        Assert.False(
            ReferenceResolver.IsHostRuntimeFrameworkAssemblyPath(
                roslynCopy,
                selfContainedPrefix,
                runtimeIsSeparateFromApp: false
            )
        )
        let (libPath, _) = BuildLibraryWithMissingDependency()
        using let selfContainedResolver = ReferenceResolver.WithReferences(
            []string{libPath},
            []string{coreLibCopy, mscorlibCopy, sysRuntimeCopy, consoleCopy, msCSharpCopy, roslynCopy}
        )
        Assert.Contains(
            selfContainedResolver.Assemblies,
            (a Assembly) -> string.Equals(a.GetName().Name, "Microsoft.CSharp", StringComparison.OrdinalIgnoreCase)
        )
        Assert.DoesNotContain(
            selfContainedResolver.Assemblies,
            (a Assembly) -> string.Equals(
                a.GetName().Name,
                "Microsoft.CodeAnalysis",
                StringComparison.OrdinalIgnoreCase
            )
        )
        // Self-contained desktop/web apps list multiple runtime packs (NETCore + WindowsDesktop + AspNetCore)
        // in their deps.json; all framework runtime-pack entries must be admitted while third-party packages stay excluded.
        let mixedPackDir = Path.Combine(scratchDir, "self-contained-mixed-packs")
        Directory.CreateDirectory(mixedPackDir)
        File.WriteAllText(Path.Combine(mixedPackDir, "DesktopApp.deps.json"), `{
  "targets": {
    ".NETCoreApp,Version=v10.0/win-x64": {
      "runtimepack.Microsoft.NETCore.App.Runtime.win-x64/10.0.0": {
        "runtime": { "System.Private.CoreLib.dll": {} }
      },
      "runtimepack.Microsoft.WindowsDesktop.App.Runtime.win-x64/10.0.0": {
        "runtime": { "WindowsBase.dll": {}, "System.Windows.Forms.dll": {}, "PresentationFramework.dll": {} }
      },
      "runtimepack.Microsoft.AspNetCore.App.Runtime.win-x64/10.0.0": {
        "runtime": { "Microsoft.AspNetCore.Http.dll": {} }
      },
      "System.Reactive/6.0.0": {
        "runtime": { "System.Reactive.dll": {} }
      }
    }
  }
}`)
        let mixedNames = ReferenceResolver.TryReadSelfContainedRuntimeAssemblyNamesForTesting(mixedPackDir)
        Assert.NotNull(mixedNames)
        let resolvedMixedNames = mixedNames!!
        Assert.True(resolvedMixedNames.Contains("System.Private.CoreLib"))
        Assert.True(resolvedMixedNames.Contains("WindowsBase"))
        Assert.True(resolvedMixedNames.Contains("System.Windows.Forms"))
        Assert.True(resolvedMixedNames.Contains("PresentationFramework"))
        Assert.True(resolvedMixedNames.Contains("Microsoft.AspNetCore.Http"))
        Assert.False(resolvedMixedNames.Contains("System.Reactive"))
        let mixedPrefix = Path.TrimEndingDirectorySeparator(Path.GetFullPath(mixedPackDir)) +
            Path.DirectorySeparatorChar
        Assert.True(
            ReferenceResolver.IsHostRuntimeFrameworkAssemblyPath(
                Path.Combine(mixedPackDir, "PresentationFramework.dll"),
                mixedPrefix,
                runtimeIsSeparateFromApp: false,
                selfContainedRuntimeNames: resolvedMixedNames
            )
        )
        Assert.True(
            ReferenceResolver.IsHostRuntimeFrameworkAssemblyPath(
                Path.Combine(
                    scratchDir,
                    "shared",
                    "Microsoft.WindowsDesktop.App",
                    "10.0.0",
                    "PresentationFramework.dll"
                ),
                runtimeDir
            )
        )
        Assert.False(
            ReferenceResolver.IsHostRuntimeFrameworkAssemblyPath(
                Path.Combine(mixedPackDir, "System.Reactive.dll"),
                mixedPrefix,
                runtimeIsSeparateFromApp: false,
                selfContainedRuntimeNames: resolvedMixedNames
            )
        )
    }

    /// Synthesizes two assemblies on disk: `DepAsmB` defining
    /// `Dep.Marker`, and `LibAsmA` defining `Lib.Widget` with a
    /// static method `M(Dep.Marker)` so that LibAsmA carries an assembly
    /// reference to DepAsmB. Only the LibAsmA path is returned for use; the
    /// DepAsmB path is deliberately withheld from the resolver to model an
    /// incomplete transitive closure.
    private func BuildLibraryWithMissingDependency()(LibPath string, DepPath string) {
        let coreAssembly = typeof(object).Assembly
        let depName = AssemblyName("DepAsmB"){Version = Version(1, 0, 0, 0)}
        let depBuilder = PersistedAssemblyBuilder(depName, coreAssembly)
        let depModule = depBuilder.DefineDynamicModule("DepAsmB")
        let marker = depModule.DefineType("Dep.Marker", TypeAttributes.Public | TypeAttributes.Class)
        marker.CreateType()
        let depPath = Path.Combine(scratchDir, "DepAsmB.dll")
        depBuilder.Save(depPath)
        let libName = AssemblyName("LibAsmA"){Version = Version(1, 0, 0, 0)}
        let libBuilder = PersistedAssemblyBuilder(libName, coreAssembly)
        let libModule = libBuilder.DefineDynamicModule("LibAsmA")
        let widget = libModule.DefineType("Lib.Widget", TypeAttributes.Public | TypeAttributes.Class)
        let method = widget.DefineMethod(
            "M",
            MethodAttributes.Public | MethodAttributes.Static,
            typeof(Void),
            cast[[]Type]([]TypeBuilder{marker})
        )
        method.GetILGenerator().Emit(OpCodes.Ret)
        widget.CreateType()
        let libPath = Path.Combine(scratchDir, "LibAsmA.dll")
        libBuilder.Save(libPath)
        return (libPath, depPath)
    }
}
