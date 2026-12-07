// <copyright file="Issue6425MissingAssemblyReferenceTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Compiler
import GSharp.Core.CodeAnalysis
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
import Xunit
import GSharpCompilation = GSharp.Core.CodeAnalysis.Compilation.Compilation
import GSharpDiagnostic = GSharp.Core.CodeAnalysis.Diagnostic
import GSharpSyntaxTree = GSharp.Core.CodeAnalysis.Syntax.SyntaxTree

/// Issue #6425: when a referenced assembly depends on types in an unreferenced
/// assembly, binding must report a located GS0647 diagnostic naming the missing
/// type and assembly instead of throwing FileNotFoundException /
/// InvalidOperationException or aborting gsc with GS9997.
class Issue6425MissingAssemblyReferenceTests : IDisposable {
    private let scratchDir string
    private let directRefPath string
    private let missingDepPath string

    init() {
        scratchDir = Path.Combine(AppContext.BaseDirectory, "gs6425-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(scratchDir)
        let (depPath, refPath) = BuildTwoAssemblyFixture(scratchDir)
        missingDepPath = depPath
        directRefPath = refPath
    }

    func Dispose() {
        try {
            if Directory.Exists(scratchDir) {
                Directory.Delete(scratchDir, recursive: true)
            }
        } catch (IOException) { } catch (UnauthorizedAccessException) { }
    }

    @Fact
    func LibraryHost_MissingBaseType_ExtensionFallback_ReportsLocatedGS0647_AndBindsRestOfCompilation() {
        let source = `package Repro

import System
import DirectRef

public shared class Program {
    public func Trigger() int32 {
        let o = DerivedOptions.Default
        return o.Kind()
    }

    public func UnrelatedGood() int32 -> Standalone.Add(2, 3)

    public func UnrelatedError() int32 -> unknownIdentifier
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "Repro.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        Assert.NotEmpty(diagnostics)
        Assert.DoesNotContain(diagnostics, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        let missing = Assert.Single(diagnostics, (d GSharpDiagnostic) -> d.Id == "GS0647")
        Assert.Equal(8, missing.Location.StartLine)
        Assert.Contains("BaseOptions", missing.Message, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", missing.Message, StringComparison.Ordinal)
        Assert.Contains("Version=2.3.4.0", missing.Message, StringComparison.Ordinal)
        // Rest of compilation was still bound.
        let unrelated = Assert.Single(diagnostics, (d GSharpDiagnostic) -> d.Id == "GS0125")
        Assert.Equal(13, unrelated.Location.StartLine)
        // SemanticModel must also succeed without throwing on the same tree.
        let semanticModel = compilation.GetSemanticModel(tree)
        for node in tree.Root.DescendantNodes() {
            let _ = semanticModel.GetTypeInfo(node)
            let _ = semanticModel.GetSymbolInfo(node)
        }
    }

    @Fact
    func Driver_MissingBaseType_ExtensionFallback_ReportsLocatedGS0647_NotGS9997() {
        let sourcePath = Path.Combine(scratchDir, "Repro.gs")
        let outputPath = Path.Combine(scratchDir, "Repro.dll")
        File.WriteAllText(sourcePath, `package Repro

import System
import DirectRef

public shared class Program {
    public func Main(args[]string) int32 {
        let o = DerivedOptions.Default
        let k = o.Kind()
        Console.WriteLine(k)
        return 0
    }
}
`)
        let (exitCode, stdout, stderr) = RunDriver(
            []string{"/target:exe", "/out:" + outputPath, "/reference:" + directRefPath, sourcePath}
        )
        let combined = stdout + stderr
        Assert.NotEqual(0, exitCode)
        Assert.DoesNotContain("GS9997", combined, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", combined, StringComparison.Ordinal)
        Assert.Contains("GS0647", combined, StringComparison.Ordinal)
        Assert.Contains("Repro.gs(9,", combined, StringComparison.Ordinal)
        Assert.Contains("BaseOptions", combined, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", combined, StringComparison.Ordinal)
    }

    @Fact
    func LibraryHost_MissingMemberTypes_AndInheritedMembers_ReportLocatedGS0647() {
        let source = `package Repro

import DirectRef

public shared class Probe {
    public func InheritedMethod() int32 {
        let o = DerivedOptions.Default
        return o.BaseMethod()
    }

    public func InheritedProperty() int32 {
        let o = DerivedOptions.Default
        return o.BaseProp
    }

    public func MissingReturnInstance() object {
        let o = DerivedOptions.Default
        return o.GetToken()
    }

    public func MissingReturnStatic() object -> DerivedOptions.StaticMakeToken()

    public func MissingPropertyInstance() object {
        let c = Container()
        return c.Options
    }

    public func MissingPropertyStatic() object -> Container.StaticOptions
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "Probe.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        Assert.NotEmpty(diagnostics)
        Assert.DoesNotContain(diagnostics, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        let gs0647 = diagnostics.Where((d GSharpDiagnostic) -> d.Id == "GS0647").ToArray()
        Assert.Equal(6, gs0647.Length)
        Assert.Contains(
            gs0647,
            (d GSharpDiagnostic) -> d.Location.StartLine == 7 && d.Message.Contains(
                "BaseOptions",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            gs0647,
            (d GSharpDiagnostic) -> d.Location.StartLine == 12 && d.Message.Contains(
                "BaseOptions",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            gs0647,
            (d GSharpDiagnostic) -> d.Location.StartLine == 17 && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            gs0647,
            (d GSharpDiagnostic) -> d.Location.StartLine == 20 && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            gs0647,
            (d GSharpDiagnostic) -> d.Location.StartLine == 24 && d.Message.Contains(
                "BaseOptions",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            gs0647,
            (d GSharpDiagnostic) -> d.Location.StartLine == 27 && d.Message.Contains(
                "BaseOptions",
                StringComparison.Ordinal
            )
        )
        Assert.All(
            gs0647,
            (d GSharpDiagnostic) -> Assert.Contains("MissingDep6425", d.Message, StringComparison.Ordinal)
        )
    }

    @Fact
    func LibraryHost_MissingInterfaceAndBaseClassInheritance_ReportLocatedGS0647() {
        let source = `package Repro

import DirectRef

public class SubOptions : OpenDerivedOptions {
}

public shared class Probe {
    public func MissingInterfaceMember() int32 {
        let c = ContractImpl()
        return c.MissingMember()
    }
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "Inherit.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        Assert.NotEmpty(diagnostics)
        Assert.DoesNotContain(diagnostics, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        let gs0647 = diagnostics.Where((d GSharpDiagnostic) -> d.Id == "GS0647").ToArray()
        Assert.NotEmpty(gs0647)
        Assert.Contains(
            gs0647,
            (d GSharpDiagnostic) -> d.Location.StartLine == 4 && d.Message.Contains(
                "BaseOptions",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            gs0647,
            (d GSharpDiagnostic) -> d.Location.StartLine == 10 && d.Message.Contains(
                "IBaseContract",
                StringComparison.Ordinal
            )
        )
    }

    @Fact
    func LibraryHost_RoslynCSharpWithoutCommon_AccessorChainToExtension_DoesNotThrow_AndReportsLocatedGS0647() {
        let csharpDllPath = typeof(CSharpParseOptions).Assembly.Location
        let source = `package Repro

import System
import Microsoft.CodeAnalysis.CSharp

public shared class Probe {
    public func ParseOptionsKind() object {
        let o = CSharpParseOptions.Default
        return o.Kind()
    }

    public func TokenExtension() object {
        let t = SyntaxFactory.Identifier("x")
        return t.ToString()
    }
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{csharpDllPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "RoslynRepro.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        Assert.NotEmpty(diagnostics)
        Assert.DoesNotContain(diagnostics, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        let gs0647 = diagnostics.Where((d GSharpDiagnostic) -> d.Id == "GS0647").ToArray()
        Assert.NotEmpty(gs0647)
        Assert.Contains(
            gs0647,
            (d GSharpDiagnostic) -> d.Location.StartLine == 8 && d.Message.Contains(
                "ParseOptions",
                StringComparison.Ordinal
            ) &&
                d.Message.Contains("Microsoft.CodeAnalysis", StringComparison.Ordinal)
        )
        Assert.Contains(
            gs0647,
            (d GSharpDiagnostic) -> d.Location.StartLine == 12 && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            ) &&
                d.Message.Contains("Microsoft.CodeAnalysis", StringComparison.Ordinal)
        )
    }

    @Fact
    func LibraryHost_OwnMembersOnDerivedType_AndUnrelatedMissingCalls_PreserveExpectedBehavior() {
        let source = `package Repro

import System
import DirectRef

public shared class Probe {
    public func OwnSurface() int32 {
        let o = DerivedOptions.Default
        return o.OwnMethod() + o.OwnProp + o.OwnExt()
    }

    public func UnrelatedStringCall(s string) int32 -> s.Kind()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "Neighbor.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let errors = diagnostics.Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        let onlyError = Assert.Single(errors)
        Assert.Equal("GS0159", onlyError.Id)
        Assert.Equal(11, onlyError.Location.StartLine)
    }

    @Fact
    func Driver_UnreferencedTransitiveDepNotTouched_StillSucceedsWithAdvisoryGS9100() {
        let sourcePath = Path.Combine(scratchDir, "Unused.gs")
        let outputPath = Path.Combine(scratchDir, "Unused.dll")
        File.WriteAllText(sourcePath, `package Unused

import DirectRef

public shared class Program {
    public func Run() int32 -> Standalone.Add(1, 2)
}
`)
        let (exitCode, stdout, stderr) = RunDriver(
            []string{"/target:library", "/out:" + outputPath, "/reference:" + directRefPath, sourcePath}
        )
        let combined = stdout + stderr
        Assert.Equal(0, exitCode)
        Assert.DoesNotContain("GS0647", combined, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9997", combined, StringComparison.Ordinal)
        Assert.Contains("GS9100", combined, StringComparison.Ordinal)
    }

    @Fact
    func Driver_ExplicitMissingReferencePath_StillFailsWithValidationError() {
        let sourcePath = Path.Combine(scratchDir, "App.gs")
        let outputPath = Path.Combine(scratchDir, "App.dll")
        let missingPath = Path.Combine(scratchDir, "DoesNotExist.dll")
        File.WriteAllText(sourcePath, "package App\npublic shared class Program { public func Run() int32 -> 1 }\n")
        let (exitCode, stdout, stderr) = RunDriver(
            []string{"/target:library", "/out:" + outputPath, "/reference:" + missingPath, sourcePath}
        )
        let combined = stdout + stderr
        Assert.NotEqual(0, exitCode)
        Assert.Contains("Unable to load reference", combined, StringComparison.Ordinal)
        Assert.DoesNotContain("GS0647", combined, StringComparison.Ordinal)
    }

    @Fact
    func LibraryHost_HiddenMethodOnDerivedOverBaseOverMissingBase_BindsWithoutThrowing() {
        let source = `package Repro

import DirectRef

public shared class Probe {
    public func Run() int32 {
        let leaf = LeafDerivedOptions.Default
        return leaf.Shadowed()
    }
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "HiddenMethod.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        Assert.DoesNotContain(diagnostics, (d GSharpDiagnostic) -> d.IsError)
    }

    @Fact
    func LibraryHost_ExtensionMethodWithMissingReturnType_ReportsLocatedGS0647_PreservingHealthyAndUnrelated() {
        let source = `package Repro

import System
import DirectRef

public shared class Probe {
    public func MissingExt() object {
        let h = Holder()
        return h.Read()
    }

    public func HealthyExt() int32 {
        let h = Holder()
        return h.Read(5)
    }

    public func UnrelatedReceiver(s string) object -> s.Read()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "ExtMissing.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let errors = diagnostics.Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(2, errors.Length)
        let missing = Assert.Single(errors, (d GSharpDiagnostic) -> d.Id == "GS0647")
        Assert.Equal(8, missing.Location.StartLine)
        Assert.Contains("SyntaxToken", missing.Message, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", missing.Message, StringComparison.Ordinal)
        let unrelated = Assert.Single(errors, (d GSharpDiagnostic) -> d.Id == "GS0159")
        Assert.Equal(16, unrelated.Location.StartLine)
    }

    @Fact
    func LibraryHost_GenericWithMissingConstraint_ReportsLocatedGS0647() {
        let source = `package Repro

import DirectRef

public shared class Probe {
    public func UseClause(x GenericWithMissingConstraint[string]?) int32 -> 0

    public func UseCtor() object -> GenericWithMissingConstraint[string]()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "MissingConstraint.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let gs0647 = diagnostics.Where((d GSharpDiagnostic) -> d.Id == "GS0647").ToArray()
        Assert.Equal(2, gs0647.Length)
        Assert.Contains(
            gs0647,
            (d GSharpDiagnostic) -> d.Location.StartLine == 5 && d.Message.Contains(
                "BaseOptions",
                StringComparison.Ordinal
            ) &&
                d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
        )
        Assert.Contains(
            gs0647,
            (d GSharpDiagnostic) -> d.Location.StartLine == 7 && d.Message.Contains(
                "BaseOptions",
                StringComparison.Ordinal
            ) &&
                d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
        )
    }

    @Fact
    func LibraryHost_TransitiveMissingInterface_NamesMissingInterfaceNotOuter() {
        let source = `package Repro

import DirectRef

public class ImplOuter : IOuter {
}

public shared class Probe {
    public func UseOuter(o IOuter) int32 -> o.MissingMember()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "TransitiveIface.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let gs0647 = diagnostics.Where((d GSharpDiagnostic) -> d.Id == "GS0647").ToArray()
        Assert.Equal(2, gs0647.Length)
        Assert.Contains(
            gs0647,
            (d GSharpDiagnostic) -> d.Location.StartLine == 4 && d.Message.Contains(
                "IBaseContract",
                StringComparison.Ordinal
            ) &&
                d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
        )
        Assert.Contains(
            gs0647,
            (d GSharpDiagnostic) -> d.Location.StartLine == 8 && d.Message.Contains(
                "IBaseContract",
                StringComparison.Ordinal
            ) &&
                d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
        )
        Assert.All(gs0647, (d GSharpDiagnostic) -> Assert.DoesNotContain("IOuter", d.Message, StringComparison.Ordinal))
    }

    @Fact
    func LibraryHost_HomonymousTypeInUnrelatedAssembly_StillReportsMissingAssemblyGS0647() {
        let bclReferences = ReferenceResolver
            .HostTrustedPlatformAssemblyPaths()
            .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
            .ToArray()
        let otherDepPath = Path.Combine(scratchDir, "OtherDep6425.dll")
        let otherDepComp = CSharpCompilation.Create(
            "OtherDep6425",
            []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(`namespace MissingDep {
    public struct SyntaxToken {
        public int RawKind;
    }
}`)},
            bclReferences,
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        {
            using let stream = File.Create(otherDepPath)
            let emitted = otherDepComp.Emit(stream)
            Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
        }
        let source = `package Repro

import DirectRef

public shared class Probe {
    public func Run() object -> DerivedOptions.StaticMakeToken()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath, otherDepPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "Homonymous.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let missing = Assert.Single(diagnostics, (d GSharpDiagnostic) -> d.Id == "GS0647")
        Assert.Equal(5, missing.Location.StartLine)
        Assert.Contains("SyntaxToken", missing.Message, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", missing.Message, StringComparison.Ordinal)
    }

    @Fact
    func LibraryHost_OmittedThirdPartySystemPrefixedDependency_ReportsLocatedGS0647() {
        let bclReferences = ReferenceResolver
            .HostTrustedPlatformAssemblyPaths()
            .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
            .ToArray()
        let thirdPartySysPath = Path.Combine(scratchDir, "System.FakeThirdParty6425.dll")
        let thirdPartyComp = CSharpCompilation.Create(
            "System.FakeThirdParty6425",
            []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(`[assembly: System.Reflection.AssemblyVersion("4.5.0.0")]
namespace System.FakeThirdParty {
    public abstract class ThirdPartyBase { }
}`)},
            bclReferences,
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        {
            using let stream = File.Create(thirdPartySysPath)
            let emitted = thirdPartyComp.Emit(stream)
            Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
        }
        let consumerPath = Path.Combine(scratchDir, "ConsumerOfFakeSystem6425.dll")
        let consumerComp = CSharpCompilation.Create(
            "ConsumerOfFakeSystem6425",
            []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(`using System.FakeThirdParty;
namespace ConsumerFakeSys {
    public sealed class DerivedFromFakeSystem : ThirdPartyBase {
        public static DerivedFromFakeSystem Default => new DerivedFromFakeSystem();
    }
}`)},
            bclReferences.Append(MetadataReference.CreateFromFile(thirdPartySysPath)),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        {
            using let stream = File.Create(consumerPath)
            let emitted = consumerComp.Emit(stream)
            Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
        }
        let source = `package Repro

import ConsumerFakeSys

public shared class Probe {
    public func Run() int32 {
        let d = DerivedFromFakeSystem.Default
        return d.MissingMethod()
    }
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{consumerPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "FakeSys.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let missing = Assert.Single(diagnostics, (d GSharpDiagnostic) -> d.Id == "GS0647")
        Assert.Equal(7, missing.Location.StartLine)
        Assert.Contains("ThirdPartyBase", missing.Message, StringComparison.Ordinal)
        Assert.Contains("System.FakeThirdParty6425", missing.Message, StringComparison.Ordinal)
    }

    @Fact
    func LibraryHost_GenericMethodsWithMissingConstraints_ReportLocatedGS0647() {
        let source = `package Repro

import DirectRef

public shared class Probe {
    public func StaticCall() int32 -> Holder.ConstrainedStatic[string]()

    public func InstanceCall() int32 {
        let h = Holder()
        return h.ConstrainedInstance[string]()
    }

    public func ExtCall() int32 {
        let h = Holder()
        return h.ConstrainedExt[string]()
    }
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "MethodMissingConstraint.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let gs0647 = diagnostics.Where((d GSharpDiagnostic) -> d.Id == "GS0647").ToArray()
        Assert.Equal(3, gs0647.Length)
        Assert.Contains(gs0647, (d GSharpDiagnostic) -> d.Location.StartLine == 5)
        Assert.Contains(gs0647, (d GSharpDiagnostic) -> d.Location.StartLine == 9)
        Assert.Contains(gs0647, (d GSharpDiagnostic) -> d.Location.StartLine == 14)
        Assert.All(
            gs0647,
            (d GSharpDiagnostic) -> {
                Assert.Contains("BaseOptions", d.Message, StringComparison.Ordinal)
                Assert.Contains("MissingDep6425", d.Message, StringComparison.Ordinal)
            }
        )
    }

    @Fact
    func LibraryHost_ClassConstrainedGenericOverTypeWithMissingBase_ReportsLocatedGS0647() {
        let source = `package Repro

import System
import DirectRef

public shared class Probe {
    public func Use(w WeakReference[DerivedOptions]?) int32 -> 0
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "WeakRefDerived.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let missing = Assert.Single(diagnostics, (d GSharpDiagnostic) -> d.Id == "GS0647")
        Assert.Equal(6, missing.Location.StartLine)
        Assert.Contains("BaseOptions", missing.Message, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", missing.Message, StringComparison.Ordinal)
    }

    @Fact
    func LibraryHost_ConstructorWithMissingOptionalParameter_ReportsGS0647_AndPreservesStructZeroInit() {
        let source = `package Repro

import DirectRef

public shared class Probe {
    public func BadCtor() object -> OptionalMissingCtor(1)

    public func StructZeroInit() StructWithMissingCtor -> StructWithMissingCtor()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "CtorMissing.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let errors = diagnostics.Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        let missing = Assert.Single(errors)
        Assert.Equal("GS0647", missing.Id)
        Assert.Equal(5, missing.Location.StartLine)
        Assert.Contains("BaseOptions", missing.Message, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", missing.Message, StringComparison.Ordinal)
    }

    @Fact
    func LibraryHost_GenericExtensionReceiverConstraints_GenericArgs_AndArrays_MatchAccurately() {
        let source = `package Repro

import System
import System.Collections.Generic
import DirectRef

public shared class Probe {
    public func StructExtOnString(s string) object -> s.ReadStruct()

    public func StructExtOnInt(n int32) object -> n.ReadStruct()

    public func DictExtMismatch(d Dictionary[string, int32]) object -> d.ReadDict()

    public func DictExtMatch(d Dictionary[int32, string]) object -> d.ReadDict()

    public func ArrayExtMatch(a[]int32) object -> a.ReadArray()

    public func MultiDimArrayExtMatch(g[,]int32) object -> g.ReadGrid()

    public func ArrayExtMismatch(s string) object -> s.ReadArray()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "ExtReceiverShapes.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let errors = diagnostics.Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(7, errors.Length)
        Assert.Contains(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 7 && d.Id == "GS0159")
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 9 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 11 && d.Id == "GS0159")
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 13 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 15 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 17 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 19 && d.Id == "GS0159")
    }

    @Fact
    func DerivedWithUnavailableShadow_HidesBaseMethodAndReportsMissingAssemblyReference() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func CallShadowed() object {
        let leaf = ShadowingMissingLeaf.Default
        return leaf.Shadowed()
    }

    public func CallUnshadowedOverload() int32 {
        let leaf = ShadowingMissingLeaf.Default
        return leaf.Shadowed(5)
    }
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "UnavailableShadow.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let errors = diagnostics.Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        let error = Assert.Single(errors)
        Assert.Equal("GS0647", error.Id)
        Assert.Equal(5, error.Location.StartLine)
        Assert.Contains("SyntaxToken", error.Message, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", error.Message, StringComparison.Ordinal)
    }

    @Fact
    func StaticAndInstanceGenericCalls_WithUnprojectableArgument_ReportMissingAssemblyReference() {
        let (depPath, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func StaticCall() object {
        let o = DerivedOptions.Default
        return Holder.EchoStatic(o.GetToken())
    }

    public func InstanceCall(h Holder) object {
        let o = DerivedOptions.Default
        return h.EchoInstance(o.GetToken())
    }
}
`
        // Simulate a host fallback assembly that exists in hostPaths but not in explicit references
        // so ProjectClrType throws InvalidOperationException during overload resolution.
        let hostPaths = ReferenceResolver.HostTrustedPlatformAssemblyPaths().Append(depPath).ToArray()
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath}, hostPaths)
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "UnprojectableStaticInstance.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let errors = diagnostics.Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(2, errors.Length)
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 5 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            ) &&
                d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 10 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            ) &&
                d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
        )
    }

    @Fact
    func GenericMethodsWithClassConstraint_TypeArgWithMissingBase_ReportMissingAssemblyReference() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func StaticCall() int32 -> Holder.TakeClass[DerivedOptions]()

    public func InstanceCall(h Holder) int32 -> h.TakeClassInstance[DerivedOptions]()

    public func ExtensionCall(h Holder) int32 -> h.TakeClassExt[DerivedOptions]()

    public func HealthyCall(h Holder) int32 -> Holder.TakeClass[string]() + h.TakeClassInstance[string]() + h.TakeClassExt[string]()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "ClassConstraintMissingBase.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let errors = diagnostics.Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(3, errors.Length)
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 3 && d.Id == "GS0647" && d.Message.Contains(
                "BaseOptions",
                StringComparison.Ordinal
            ) &&
                d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 5 && d.Id == "GS0647" && d.Message.Contains(
                "BaseOptions",
                StringComparison.Ordinal
            ) &&
                d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 7 && d.Id == "GS0647" && d.Message.Contains(
                "BaseOptions",
                StringComparison.Ordinal
            ) &&
                d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
        )
    }

    @Fact
    func ExtensionMethod_ConstructedConstraint_InvariantNestedVariance_AndAbstractNewConstraint() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef
import System.Collections.Generic

public class Consumer {
    public func ConstructedConstraintMatch(items List[int32]) object -> items.ReadCollectionOfInt()

    public func ConstructedConstraintMismatch(items List[string]) object -> items.ReadCollectionOfInt()

    public func InvariantNestedVarianceMismatch(d Dictionary[IEnumerable[string], int32]) object -> d.ReadDictOfEnumerableObject()

    public func InvariantNestedVarianceMatch(d Dictionary[IEnumerable[object], int32]) object -> d.ReadDictOfEnumerableObject()

    public func AbstractNewConstraintMismatch(a AbstractWithPublicCtor) object -> a.ReadNew()

    public func ConcreteNewConstraintMatch(c ConcreteWithPublicCtor) object -> c.ReadNew()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "ExtConstraintVarianceNew.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let errors = diagnostics.Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(6, errors.Length)
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 4 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 6 && d.Id == "GS0159")
        Assert.Contains(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 8 && d.Id == "GS0159")
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 10 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 12 && d.Id == "GS0159")
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 14 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
    }

    @Fact
    func StaticShadowWithMissingReturnType_HidesBaseStaticMethodAndReportsGS0647() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func CallShadowedStatic() object -> StaticShadowLeaf.M()

    public func CallHealthyBaseStatic() int32 -> StaticShadowBase.M()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "StaticShadowMissing.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let errors = diagnostics.Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        let error = Assert.Single(errors)
        Assert.Equal("GS0647", error.Id)
        Assert.Equal(3, error.Location.StartLine)
        Assert.Contains("SyntaxToken", error.Message, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", error.Message, StringComparison.Ordinal)
    }

    @Fact
    func ParameterizedShadowAndIndexer_WithMissingReturnType_HideBaseMembersAndReportGS0647() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func CallShadowedInt() object {
        let leaf = ParamShadowLeaf.Default
        return leaf.Shadowed(5)
    }

    public func CallUnshadowedString() int32 {
        let leaf = ParamShadowLeaf.Default
        return leaf.Shadowed("ok")
    }

    public func ReadShadowedIntIndexer() object {
        let leaf = ParamShadowLeaf.Default
        return leaf[0]
    }

    public func ReadUnshadowedStringIndexer() int32 {
        let leaf = ParamShadowLeaf.Default
        return leaf["ok"]
    }
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "ParamShadowAndIndexer.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let errors = diagnostics.Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(2, errors.Length)
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 5 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            ) &&
                d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 15 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            ) &&
                d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
        )
    }

    @Fact
    func ExtensionMethod_SliceInvariance_RectCovariance_Contravariance_AndDependentTypeParams() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef
import System
import System.Collections.Generic

public class Consumer {
    public func SliceCovarianceDisallowed(xs[]string) object -> xs.ReadObjects()

    public func SliceExactMatch(xs[]object) object -> xs.ReadObjects()

    public func RectCovarianceAllowed(g[,]string) object -> g.ReadObjectGrid()

    public func RectValueTypeDisallowed(g[,]int32) object -> g.ReadObjectGrid()

    public func ContravariantMatch(c IComparer[object]) object -> c.ReadStringComparer()

    public func ContravariantValueTypeDisallowed(c IComparer[object]) object -> c.ReadIntComparer()

    public func DependentTupleMatch(t Tuple[string, object]) object -> t.ReadDependentTuple()

    public func DependentTupleMismatch(t Tuple[object, string]) object -> t.ReadDependentTuple()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "ExtVarianceAndDependent.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let errors = diagnostics.Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(8, errors.Length)
        Assert.Contains(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 5 && d.Id == "GS0159")
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 7 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 9 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 11 && d.Id == "GS0159")
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 13 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 15 && d.Id == "GS0159")
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 17 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 19 && d.Id == "GS0159")
    }

    @Fact
    func UnavailableInstanceMethod_TakesPrecedenceOverHealthyExtension_WhenApplicable() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func HijackBlocked(h InstanceVsExtHost) object -> h.Read()

    public func ExtensionAllowedWhenArityDiffers(h InstanceVsExtHost) int32 -> h.Read(5)
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "InstanceVsExt.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let errors = diagnostics.Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        let error = Assert.Single(errors)
        Assert.Equal("GS0647", error.Id)
        Assert.Equal(3, error.Location.StartLine)
        Assert.Contains("SyntaxToken", error.Message, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", error.Message, StringComparison.Ordinal)
    }

    @Fact
    func UnavailablePropertyAndFieldShadows_BlockBaseAccessAndReportGS0647_WhilePrivateShadowDoesNot() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func ReadShadowedProp(leaf PropFieldLeaf) object -> leaf.P

    public func WriteShadowedProp(leaf PropFieldLeaf) {
        leaf.P = 1
    }

    public func ReadShadowedField(leaf PropFieldLeaf) object -> leaf.F

    public func WriteShadowedField(leaf PropFieldLeaf) {
        leaf.F = 1
    }

    public func PrivateShadowDoesNotBlockBase(leaf PropFieldLeaf) int32 -> leaf.PrivHidden
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "PropFieldShadows.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let errors = diagnostics.Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(4, errors.Length)
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 3 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 6 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 9 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 12 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
    }

    @Fact
    func GenericOwnerTypeParameterShadow_MethodAndIndexer_HideBaseAndReportGS0647() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func CallGenericShadow(leaf GenericShadowLeaf[string]) object -> leaf.M("hi")

    public func ReadGenericIndexerShadow(leaf GenericShadowLeaf[string]) object -> leaf["hi"]
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "GenericOwnerShadow.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let errors = diagnostics.Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(2, errors.Length)
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 3 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 5 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
    }

    @Fact
    func ExtensionMethod_ContravariantGenericSupertype_AndExplicitOrUninferrableTypeArgs() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef
import System.Collections.Generic

public class Consumer {
    public func ContravariantListToObjectMatch(c IComparer[object]) object -> c.ReadListComparer()

    public func ContravariantListToStringMismatch(c IComparer[string]) object -> c.ReadListComparer()

    public func ExplicitTypeArgConstraintMismatch(h Holder) object -> h.ReadConstrainedStruct[string]()

    public func UninferrableTypeArgMismatch(h Holder) object -> h.ReadConstrainedStruct()

    public func ExplicitTypeArgConstraintMatch(h Holder) object -> h.ReadConstrainedStruct[int32]()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "ExtContravariantExplicit.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let errors = diagnostics.Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(5, errors.Length)
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 4 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 6 && d.Id == "GS0159")
        Assert.Contains(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 8 && d.Id == "GS0159")
        Assert.Contains(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 10 && d.Id == "GS0159")
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 12 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
    }

    @Fact
    func TypeForwardedParameterShadow_AndForwardedMissingType_ReportActualImplAssembly() {
        let bclReferences = ReferenceResolver
            .HostTrustedPlatformAssemblyPaths()
            .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
            .ToArray()
        let targetPath = Path.Combine(scratchDir, "Target6425.dll")
        let targetComp = CSharpCompilation.Create(
            "Target6425",
            []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(`[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace N {
    public class Widget { }
}`)},
            bclReferences,
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        {
            using let s = File.Create(targetPath)
            let r = targetComp.Emit(s)
            Assert.True(r.Success, string.Join(Environment.NewLine, r.Diagnostics))
        }
        let implPath = Path.Combine(scratchDir, "Impl6425.dll")
        let implComp = CSharpCompilation.Create(
            "Impl6425",
            []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(`[assembly: System.Reflection.AssemblyVersion("3.4.5.0")]
namespace N {
    public struct ForwardedToken { public int Kind; }
}`)},
            bclReferences,
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        {
            using let s = File.Create(implPath)
            let r = implComp.Emit(s)
            Assert.True(r.Success, string.Join(Environment.NewLine, r.Diagnostics))
        }
        let facadePath = Path.Combine(scratchDir, "Facade6425.dll")
        let facadeV1Comp = CSharpCompilation.Create(
            "Facade6425",
            []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(`[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace N {
    public class Widget { }
    public struct ForwardedToken { public int Kind; }
}`)},
            bclReferences,
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        {
            using let s = File.Create(facadePath)
            let r = facadeV1Comp.Emit(s)
            Assert.True(r.Success, string.Join(Environment.NewLine, r.Diagnostics))
        }
        let baseLibPath = Path.Combine(scratchDir, "BaseFwd6425.dll")
        let baseLibV1Comp = CSharpCompilation.Create(
            "BaseFwd6425",
            []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(`[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace ConsumerFwd {
    public class BaseForForwarded {
        public int Take(N.Widget w) => 1;
    }
}`)},
            bclReferences.Append(MetadataReference.CreateFromFile(facadePath)),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        {
            using let s = File.Create(baseLibPath)
            let r = baseLibV1Comp.Emit(s)
            Assert.True(r.Success, string.Join(Environment.NewLine, r.Diagnostics))
        }
        let leafLibPath = Path.Combine(scratchDir, "LeafFwd6425.dll")
        let leafLibComp = CSharpCompilation.Create(
            "LeafFwd6425",
            []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(`namespace ConsumerFwd {
    public sealed class LeafForForwarded : BaseForForwarded {
        public new N.ForwardedToken Take(N.Widget w) => default;
    }
}`)},
            bclReferences.Append(MetadataReference.CreateFromFile(facadePath)).Append(
                MetadataReference.CreateFromFile(baseLibPath)
            ),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        {
            using let s = File.Create(leafLibPath)
            let r = leafLibComp.Emit(s)
            Assert.True(r.Success, string.Join(Environment.NewLine, r.Diagnostics))
        }
        // Upgrade Facade6425 to a type-forwarding facade (Widget -> Target6425, ForwardedToken -> Impl6425)
        // and BaseFwd6425 to reference Target6425 directly, while omitting Impl6425 from references.
        let facadeV2Comp = CSharpCompilation.Create(
            "Facade6425",
            []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(`[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
[assembly: System.Runtime.CompilerServices.TypeForwardedTo(typeof(N.Widget))]
[assembly: System.Runtime.CompilerServices.TypeForwardedTo(typeof(N.ForwardedToken))]`)},
            bclReferences.Append(MetadataReference.CreateFromFile(targetPath)).Append(
                MetadataReference.CreateFromFile(implPath)
            ),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        {
            using let s = File.Create(facadePath)
            let r = facadeV2Comp.Emit(s)
            Assert.True(r.Success, string.Join(Environment.NewLine, r.Diagnostics))
        }
        let baseLibV2Comp = CSharpCompilation.Create(
            "BaseFwd6425",
            []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(`[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace ConsumerFwd {
    public class BaseForForwarded {
        public int Take(N.Widget w) => 1;
    }
}`)},
            bclReferences.Append(MetadataReference.CreateFromFile(targetPath)),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        {
            using let s = File.Create(baseLibPath)
            let r = baseLibV2Comp.Emit(s)
            Assert.True(r.Success, string.Join(Environment.NewLine, r.Diagnostics))
        }
        let source = `import ConsumerFwd
import N

public class Caller {
    public func Use(leaf LeafForForwarded, w Widget) object -> leaf.Take(w)
}
`
        using let resolver = ReferenceResolver.WithReferences(
            []string{targetPath, facadePath, baseLibPath, leafLibPath}
        )
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "ForwardedShadowAndImpl.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let errors = diagnostics.Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        let error = Assert.Single(errors)
        Assert.Equal("GS0647", error.Id)
        Assert.Equal(4, error.Location.StartLine)
        Assert.Contains("N.ForwardedToken", error.Message, StringComparison.Ordinal)
        Assert.Contains("Impl6425, Version=3.4.5.0", error.Message, StringComparison.Ordinal)
        Assert.DoesNotContain("Facade6425", error.Message, StringComparison.Ordinal)
    }

    @Fact
    func UnavailableInstanceMethod_SameArityIncompatibleParameter_AllowsHealthyExtension() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func IncompatibleArgAllowsExtension(h InstanceVsExtHost) int32 -> h.ReadStr(5)

    public func MatchingArgReportsMissingRef(h InstanceVsExtHost) object -> h.ReadStr("hi")
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "SameArityInstanceVsExt.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let errors = diagnostics.Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        let error = Assert.Single(errors)
        Assert.Equal("GS0647", error.Id)
        Assert.Equal(5, error.Location.StartLine)
        Assert.Contains("SyntaxToken", error.Message, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", error.Message, StringComparison.Ordinal)
    }

    @Fact
    func ExtensionMethod_ImplicitNumericConversionAndParamsExpansion_ReportGS0647() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func NumericWideningMatches(h Holder) object -> h.ReadLong(1)

    public func ExpandedParamsMatches(h Holder) object -> h.ReadParamsLong(1, 2)

    public func IncompatibleArgKeepsGS0159(h Holder) object -> h.ReadLong("bad")
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "ExtNumericAndParams.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let errors = diagnostics.Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(3, errors.Length)
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 3 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 5 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 7 && d.Id == "GS0159")
    }

    @Fact
    func FriendAssemblyInternalUnavailableShadow_HidesPublicBaseMethodAndReportsGS0647() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func Call(leaf InternalShadowLeaf) object -> leaf.M()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let friendTree = GSharpSyntaxTree.Parse(SourceText.From(source, "FriendInternalShadow.gs"))
        let friendCompilation = GSharpCompilation(resolver, friendTree){
            IsLibrary = true,
            AssemblyName = "FriendConsumer6425"
        }
        let friendErrors = friendCompilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        let friendError = Assert.Single(friendErrors)
        Assert.Equal("GS0647", friendError.Id)
        Assert.Equal(3, friendError.Location.StartLine)
        Assert.Contains("SyntaxToken", friendError.Message, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", friendError.Message, StringComparison.Ordinal)
        let nonFriendTree = GSharpSyntaxTree.Parse(SourceText.From(source, "NonFriendInternalShadow.gs"))
        let nonFriendCompilation = GSharpCompilation(resolver, nonFriendTree){
            IsLibrary = true,
            AssemblyName = "NonFriendConsumer6425"
        }
        let nonFriendErrors = nonFriendCompilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Empty(nonFriendErrors)
    }

    @Fact
    func ConstrainedInstanceMethodWithMissingConstraint_BeatsSameNamedUnconstrainedExtension() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func CallWithDerived(h Holder) int32 -> h.ConstrainedInstance[DerivedOptions]()

    public func CallWithString(h Holder) int32 -> h.ConstrainedInstance[string]()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "ConstrainedInstanceVsExt.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        let errors = diagnostics.Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(2, errors.Length)
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 3 && d.Id == "GS0647" && d.Message.Contains(
                "BaseOptions",
                StringComparison.Ordinal
            ) &&
                d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 5 && d.Id == "GS0647" && d.Message.Contains(
                "BaseOptions",
                StringComparison.Ordinal
            ) &&
                d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
        )
    }

    @Fact
    func ConstrainedInstanceMethod_IncompatibleArgs_AllowsSameNamedExtension() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func IncompatibleArgAllowsExtension(h Holder) int32 -> h.ConstrainedWithStr[string](5)

    public func MatchingArgReportsMissingConstraint(h Holder) int32 -> h.ConstrainedWithStr[string]("ok")
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "ConstrainedIncompatArg.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        let error = Assert.Single(errors)
        Assert.Equal("GS0647", error.Id)
        Assert.Equal(5, error.Location.StartLine)
        Assert.Contains("BaseOptions", error.Message, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", error.Message, StringComparison.Ordinal)
    }

    @Fact
    func PerDeclaringAssemblyFriendVisibility_DoesNotGrantFriendAccessToUnfriendlyBase() {
        let (depPath, _) = BuildTwoAssemblyFixture(scratchDir)
        let bclReferences = ReferenceResolver
            .HostTrustedPlatformAssemblyPaths()
            .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
            .ToArray()
        let unfriendlyBasePath = Path.Combine(scratchDir, "UnfriendlyBase6425.dll")
        let unfriendlyComp = CSharpCompilation.Create(
            "UnfriendlyBase6425",
            []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(`using MissingDep;
namespace CrossFriend {
    public class BaseWithInternal {
        internal SyntaxToken M() => default;
    }
}`)},
            bclReferences.Append(MetadataReference.CreateFromFile(depPath)),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        {
            using let s = File.Create(unfriendlyBasePath)
            let r = unfriendlyComp.Emit(s)
            Assert.True(r.Success, string.Join(Environment.NewLine, r.Diagnostics))
        }
        let friendlyLeafPath = Path.Combine(scratchDir, "FriendlyLeaf6425.dll")
        let friendlyComp = CSharpCompilation.Create(
            "FriendlyLeaf6425",
            []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(`[assembly: System.Runtime.CompilerServices.InternalsVisibleTo("FriendConsumer6425")]
namespace CrossFriend {
    public sealed class FriendlyLeaf : BaseWithInternal { }
    public static class FriendlyLeafExtensions {
        public static int M(this FriendlyLeaf l) => 1;
    }
}`)},
            bclReferences.Append(MetadataReference.CreateFromFile(unfriendlyBasePath)),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        {
            using let s = File.Create(friendlyLeafPath)
            let r = friendlyComp.Emit(s)
            Assert.True(r.Success, string.Join(Environment.NewLine, r.Diagnostics))
        }
        let source = `import CrossFriend

public class Consumer {
    public func Call(leaf FriendlyLeaf) int32 -> leaf.M()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{unfriendlyBasePath, friendlyLeafPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "CrossFriendCheck.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true, AssemblyName = "FriendConsumer6425"}
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Empty(errors)
    }

    @Fact
    func FriendInternalPropFieldShadow_AndCrossKindPropertyOverFieldBarrier_ReportGS0647() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func ReadInternalProp(leaf PropFieldLeaf) object -> leaf.InternalProp

    public func ReadInternalField(leaf PropFieldLeaf) object -> leaf.InternalField

    public func ReadFieldHiddenByProp(leaf PropFieldLeaf) object -> leaf.FieldHiddenByProp

    public func WriteFieldHiddenByProp(leaf PropFieldLeaf) {
        leaf.FieldHiddenByProp = 1
    }
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let friendTree = GSharpSyntaxTree.Parse(SourceText.From(source, "FriendPropFieldBarriers.gs"))
        let friendComp = GSharpCompilation(resolver, friendTree){IsLibrary = true, AssemblyName = "FriendConsumer6425"}
        let friendErrors = friendComp.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(4, friendErrors.Length)
        Assert.All(
            friendErrors,
            (d GSharpDiagnostic) -> {
                Assert.Equal("GS0647", d.Id)
                Assert.Contains("SyntaxToken", d.Message, StringComparison.Ordinal)
            }
        )
        let nonFriendTree = GSharpSyntaxTree.Parse(SourceText.From(source, "NonFriendPropFieldBarriers.gs"))
        let nonFriendComp = GSharpCompilation(resolver, nonFriendTree){
            IsLibrary = true,
            AssemblyName = "NonFriendConsumer6425"
        }
        let nonFriendErrors = nonFriendComp.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(2, nonFriendErrors.Length)
        Assert.Contains(nonFriendErrors, (d GSharpDiagnostic) -> d.Location.StartLine == 7 && d.Id == "GS0647")
        Assert.Contains(nonFriendErrors, (d GSharpDiagnostic) -> d.Location.StartLine == 10 && d.Id == "GS0647")
    }

    @Fact
    func MoreSpecificUnavailableOverload_ReportsGS0647_InsteadOfSilentlyBindingObjectOverload() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func InstanceStringCallsMissing(h OverloadPriorityHost) object -> h.M("x")

    public func InstanceIntBindsObject(h OverloadPriorityHost) int32 -> h.M(42)

    public func StaticStringCallsMissing() object -> OverloadPriorityHost.SM("x")

    public func StaticIntBindsObject() int32 -> OverloadPriorityHost.SM(42)
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "OverloadPriorityMissing.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(2, errors.Length)
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 3 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 7 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
    }

    @Fact
    func PrivateUnavailableIndexerShadow_DoesNotHideAccessibleBaseIndexerForFriendConsumer() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func PrivateShadowLeavesBaseIndexer(leaf PrivateIndexerLeaf) int32 -> leaf[0]

    public func InternalShadowBlocksBaseIndexer(leaf InternalIndexerLeaf) object -> leaf[0]
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "PrivateVsInternalIndexer.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true, AssemblyName = "FriendConsumer6425"}
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        let error = Assert.Single(errors)
        Assert.Equal("GS0647", error.Id)
        Assert.Equal(5, error.Location.StartLine)
        Assert.Contains("SyntaxToken", error.Message, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", error.Message, StringComparison.Ordinal)
    }

    @Fact
    func MoreSpecificUnavailableExtensionOverload_ReportsGS0647_OverObjectExtension() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func StringPrefersMissingExtension(h Holder) object -> h.ReadRanked("x")

    public func IntBindsObjectExtension(h Holder) int32 -> h.ReadRanked(42)
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "ExtOverloadPriority.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        let error = Assert.Single(errors)
        Assert.Equal("GS0647", error.Id)
        Assert.Equal(3, error.Location.StartLine)
        Assert.Contains("SyntaxToken", error.Message, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", error.Message, StringComparison.Ordinal)
    }

    @Fact
    func UnavailableByRefInstanceMethod_BlocksSameSignatureByRefExtension() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func CallByRef(h InstanceVsExtHost) object {
        var n = 1
        return h.ReadRef(&n)
    }
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "ByRefInstanceVsExt.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        let error = Assert.Single(errors)
        Assert.Equal("GS0647", error.Id)
        Assert.Equal(5, error.Location.StartLine)
        Assert.Contains("SyntaxToken", error.Message, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", error.Message, StringComparison.Ordinal)
    }

    @Fact
    func SecondConstrainedInstanceOverload_IsNotShadowedByEarlierInapplicableConstrainedOverload() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func CallSecondOverload(h Holder) int32 -> h.MultiConstrained[DerivedOptions](5)
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "MultiConstrainedOverloads.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        let error = Assert.Single(errors)
        Assert.Equal("GS0647", error.Id)
        Assert.Equal(3, error.Location.StartLine)
        Assert.Contains("BaseOptions", error.Message, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", error.Message, StringComparison.Ordinal)
    }

    @Fact
    func ConstrainedGenericOverloadWithMissingConstraint_BeatsObjectOverloadAcrossStaticInstanceAndExtension() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func StaticCall() int32 -> Holder.RankConstrainedStatic(DerivedOptions.Default)

    public func InstanceCall(h Holder) int32 -> h.RankConstrainedInst(DerivedOptions.Default)

    public func ExtensionCall(h Holder) int32 -> h.RankConstrainedExt(DerivedOptions.Default)
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "ConstrainedGenericVsObject.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(3, errors.Length)
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 3 && d.Id == "GS0647" && d.Message.Contains(
                "BaseOptions",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 5 && d.Id == "GS0647" && d.Message.Contains(
                "BaseOptions",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 7 && d.Id == "GS0647" && d.Message.Contains(
                "BaseOptions",
                StringComparison.Ordinal
            )
        )
    }

    @Fact
    func DerivedStaticObjectOverload_IsNotShadowedByBaseUnavailableStaticStringOverload() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func CallLeafStatic() int32 -> StaticScopeLeaf.M("x")
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "DerivedStaticScope.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Empty(errors)
    }

    @Fact
    func NilArgument_PrefersMoreSpecificUnavailableStringOverloadOverObjectOverload() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func InstanceNilCallsMissingString(h OverloadPriorityHost) object -> h.M(nil)

    public func StaticNilCallsMissingString() object -> OverloadPriorityHost.SM(nil)

    public func InstanceNilIgnoresValueTypeMissing(h OverloadPriorityHost) int32 -> h.N(nil)
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "NilOverloadPriority.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(2, errors.Length)
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 3 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 5 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
    }

    @Fact
    func UnavailableInstanceProperty_BeatsSameNamedImportedExtensionProperty() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func ReadShadowedPropWithExtensionPresent(leaf PropFieldLeaf) object -> leaf.P
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "PropVsExtensionProp.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        let error = Assert.Single(errors)
        Assert.Equal("GS0647", error.Id)
        Assert.Equal(3, error.Location.StartLine)
        Assert.Contains("SyntaxToken", error.Message, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", error.Message, StringComparison.Ordinal)
    }

    @Fact
    func PrivateUnavailableMember_AndWrongArityCallToUnavailableMethod_KeepOrdinaryDiagnostics() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func PrivatePropKeepsGS0158(h PrivateAndArityHost) object -> h.Secret

    public func WrongArityKeepsGS0159(h PrivateAndArityHost) object -> h.TakeOne(1, 2)

    public func MatchingCallReportsGS0647(h PrivateAndArityHost) object -> h.TakeOne(1)
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "PrivateAndArityDiagnostics.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(3, errors.Length)
        Assert.Contains(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 3 && d.Id == "GS0158")
        Assert.Contains(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 5 && d.Id == "GS0159")
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 7 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
    }

    @Fact
    func UnavailableInstanceIndexer_BeatsSameNamedExtensionIndexer_WhenApplicable() {
        let (depPath, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let extIndexerPath = CompileCSharp15Fixture(scratchDir, "ExtIndexer6425", `namespace DirectRef {
    public static class ParamShadowLeafIndexExtensions {
        extension(ParamShadowLeaf leaf) {
            public int this[int i] { get => 1; set { } }
            public int this[bool b] => 2;
            public int this[int a, int b] => 3;
        }
    }
}`, []string{depPath, directRefPath})
        let source = `import DirectRef

public class Consumer {
    public func SingleIndexRead(leaf ParamShadowLeaf) object -> leaf[0]

    public func SingleIndexWrite(leaf ParamShadowLeaf) {
        leaf[0] = 1
    }

    public func MultiIndexRead(leaf ParamShadowLeaf) object -> leaf[0, 1]

    public func IncompatibleIndexAllowsExtensionIndexer(leaf ParamShadowLeaf) int32 -> leaf[true]
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath, extIndexerPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "IndexerVsExtensionIndexer.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(3, errors.Length)
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 3 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 6 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 9 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
    }

    @Fact
    func AmbiguousSplitAndOptionalParamTieBreak_AgainstUnavailableOverload_ReportGS0647() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func AmbiguousSplitReportsGS0647(h OverloadPriorityHost) object -> h.Split("x", "y")

    public func FewerParamsUnavailWins(h OverloadPriorityHost) object -> h.OptHealthy("x")

    public func FewerParamsHealthyStrictlyWins(h OverloadPriorityHost) int32 -> h.OptUnavail("x")
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "AmbiguousSplitAndOptional.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Equal(2, errors.Length)
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 3 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
        Assert.Contains(
            errors,
            (d GSharpDiagnostic) -> d.Location.StartLine == 5 && d.Id == "GS0647" && d.Message.Contains(
                "SyntaxToken",
                StringComparison.Ordinal
            )
        )
    }

    @Fact
    func NilArgument_DoesNotLetUnavailableValueTypeInstanceMethodBlockObjectExtension() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func NilBindsObjectExtension(h InstanceVsExtHost) int32 -> h.ReadInt(nil)

    public func IntReportsGS0647(h InstanceVsExtHost) object -> h.ReadInt(5)
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "NilPreExtApplicability.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        let error = Assert.Single(errors)
        Assert.Equal("GS0647", error.Id)
        Assert.Equal(5, error.Location.StartLine)
        Assert.Contains("SyntaxToken", error.Message, StringComparison.Ordinal)
    }

    @Fact
    func IntermediateBaseFriendInternalUnavailableIndexer_HidesBasePublicIndexer() {
        let (_, directRefPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `import DirectRef

public class Consumer {
    public func Read(leaf DeepIndexerLeaf) object -> leaf[0]
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{directRefPath})
        let friendTree = GSharpSyntaxTree.Parse(SourceText.From(source, "DeepIndexerFriend.gs"))
        let friendComp = GSharpCompilation(resolver, friendTree){IsLibrary = true, AssemblyName = "FriendConsumer6425"}
        let friendErrors = friendComp.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        let friendError = Assert.Single(friendErrors)
        Assert.Equal("GS0647", friendError.Id)
        Assert.Equal(3, friendError.Location.StartLine)
        Assert.Contains("SyntaxToken", friendError.Message, StringComparison.Ordinal)
        let nonFriendTree = GSharpSyntaxTree.Parse(SourceText.From(source, "DeepIndexerNonFriend.gs"))
        let nonFriendComp = GSharpCompilation(resolver, nonFriendTree){
            IsLibrary = true,
            AssemblyName = "NonFriendConsumer6425"
        }
        let nonFriendErrors = nonFriendComp.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.Empty(nonFriendErrors)
    }

    shared {
        private func BuildTwoAssemblyFixture(directory string)(DepPath string, RefPath string) {
            let bclReferences = ReferenceResolver
                .HostTrustedPlatformAssemblyPaths()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToArray()
            let depPath = Path.Combine(directory, "MissingDep6425.dll")
            let depCompilation = CSharpCompilation.Create(
                "MissingDep6425",
                []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(`[assembly: System.Reflection.AssemblyVersion("2.3.4.0")]
namespace MissingDep {
    public abstract class BaseOptions {
        public int BaseProp => 42;
        public int BaseMethod() => 7;
        public static int BaseStaticProp => 99;
    }
    public interface IBaseContract {
        string ContractName { get; }
        int ContractMethod();
    }
    public struct SyntaxToken {
        public int RawKind;
    }
    public class SyntaxNode {
        public int NodeId => 1;
    }
}`)},
                bclReferences,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
            )
            {
                using let stream = File.Create(depPath)
                let emitted = depCompilation.Emit(stream)
                Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
            }
            let refPath = Path.Combine(directory, "DirectRef6425.dll")
            let refCompilation = CSharpCompilation.Create(
                "DirectRef6425",
                []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(`using MissingDep;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
[assembly: System.Runtime.CompilerServices.InternalsVisibleTo("FriendConsumer6425")]
namespace DirectRef {
    public sealed class DerivedOptions : BaseOptions {
        public static DerivedOptions Default => new DerivedOptions();
        public int OwnProp => 10;
        public int OwnMethod() => 20;
        public SyntaxToken GetToken() => default;
        public void TakeToken(SyntaxToken t) { }
        public static SyntaxToken StaticMakeToken() => default;
    }
    public class OpenDerivedOptions : BaseOptions {
        public int OwnValue => 5;
    }
    public class MidDerivedOptions : BaseOptions {
        public int Shadowed() => 1;
        public int Shadowed(int x) => x;
        public int Shadowed(string s) => s.Length;
        public int this[int i] => i;
        public int this[string s] => s.Length;
    }
    public sealed class LeafDerivedOptions : MidDerivedOptions {
        public static LeafDerivedOptions Default => new LeafDerivedOptions();
        public new int Shadowed() => 2;
    }
    public sealed class ShadowingMissingLeaf : MidDerivedOptions {
        public static ShadowingMissingLeaf Default => new ShadowingMissingLeaf();
        public new SyntaxToken Shadowed() => default;
    }
    public sealed class ParamShadowLeaf : MidDerivedOptions {
        public static ParamShadowLeaf Default => new ParamShadowLeaf();
        public new SyntaxToken Shadowed(int x) => default;
        public new SyntaxToken this[int i] { get => default; set { } }
        public SyntaxToken this[int a, int b] => default;
    }
    public class StaticShadowBase {
        public static int M() => 1;
    }
    public sealed class StaticShadowLeaf : StaticShadowBase {
        public new static SyntaxToken M() => default;
    }
    public sealed class InstanceVsExtHost {
        public SyntaxToken Read() => default;
        public SyntaxToken ReadStr(string s) => default;
        public SyntaxToken ReadRef(ref int n) => default;
        public SyntaxToken ReadInt(int x) => default;
    }
    public sealed class PrivateAndArityHost {
        private SyntaxToken Secret => default;
        public SyntaxToken TakeOne(int x) => default;
    }
    public class DeepIndexerBase {
        public int this[int i] => i;
    }
    public class DeepIndexerMid : DeepIndexerBase {
        internal new SyntaxToken this[int i] => default;
    }
    public sealed class DeepIndexerLeaf : DeepIndexerMid { }
    public class StaticScopeBase {
        public static SyntaxToken M(string s) => default;
    }
    public sealed class StaticScopeLeaf : StaticScopeBase {
        public static int M(object o) => 1;
    }
    public class InternalShadowBase {
        public int M() => 1;
    }
    public sealed class InternalShadowLeaf : InternalShadowBase {
        internal new SyntaxToken M() => default;
    }
    public class PropFieldBase {
        public int P { get; set; }
        public int F;
        public int PrivHidden => 1;
        public int InternalProp { get; set; }
        public int InternalField;
        public int FieldHiddenByProp;
    }
    public sealed class PropFieldLeaf : PropFieldBase {
        public new SyntaxToken P { get; set; }
        public new SyntaxToken F;
        private new SyntaxToken PrivHidden => default;
        internal new SyntaxToken InternalProp { get; set; }
        internal new SyntaxToken InternalField;
        public new SyntaxToken FieldHiddenByProp { get; set; }
    }
    public sealed class OverloadPriorityHost {
        public int M(object x) => 1;
        public SyntaxToken M(string s) => default;
        public static int SM(object x) => 1;
        public static SyntaxToken SM(string s) => default;
        public int N(object x) => 1;
        public SyntaxToken N(int x) => default;
        public int Split(object a, string b) => 1;
        public SyntaxToken Split(string a, object b) => default;
        public int OptHealthy(string s, int x = 0) => 1;
        public SyntaxToken OptHealthy(string s) => default;
        public int OptUnavail(string s) => 1;
        public SyntaxToken OptUnavail(string s, int x = 0) => default;
    }
    public class IndexerBase {
        public int this[int i] => i;
    }
    public sealed class PrivateIndexerLeaf : IndexerBase {
        private new SyntaxToken this[int i] => default;
    }
    public sealed class InternalIndexerLeaf : IndexerBase {
        internal new SyntaxToken this[int i] => default;
    }
    public class GenericShadowBase<T> {
        public int M(T x) => 1;
        public int this[T key] => 2;
    }
    public sealed class GenericShadowLeaf<T> : GenericShadowBase<T> {
        public new SyntaxToken M(T x) => default;
        public new SyntaxToken this[T key] => default;
    }
    public abstract class AbstractWithPublicCtor {
        public AbstractWithPublicCtor() { }
    }
    public sealed class ConcreteWithPublicCtor {
        public ConcreteWithPublicCtor() { }
    }
    public sealed class ContractImpl : IBaseContract {
        public string ContractName => "ok";
        public int ContractMethod() => 3;
        public int OwnProp => 8;
    }
    public interface IIntermediate : IBaseContract {
        int Mid();
    }
    public interface IOuter : IIntermediate {
        int Outer();
    }
    public sealed class Holder {
        public Holder() { }
        public static int ConstrainedStatic<T>() where T : BaseOptions => 1;
        public int ConstrainedInstance<T>() where T : BaseOptions => 2;
        public int ConstrainedWithStr<T>(string s) where T : BaseOptions => 3;
        public int MultiConstrained<T>(string s) where T : BaseOptions => 1;
        public int MultiConstrained<T>(int n) where T : BaseOptions => 2;
        public static int RankConstrainedStatic<T>(T value) where T : BaseOptions => 1;
        public static int RankConstrainedStatic(object value) => 2;
        public int RankConstrainedInst<T>(T value) where T : BaseOptions => 1;
        public int RankConstrainedInst(object value) => 2;
        public static T EchoStatic<T>(T value) => value;
        public T EchoInstance<T>(T value) => value;
        public static int TakeClass<T>() where T : class => 1;
        public int TakeClassInstance<T>() where T : class => 2;
    }
    public sealed class OptionalMissingCtor {
        public OptionalMissingCtor(int n, BaseOptions? opt = null) { }
    }
    public struct StructWithMissingCtor {
        public StructWithMissingCtor(BaseOptions opt) { }
    }
    public class Container {
        public BaseOptions Options => null!;
        public static BaseOptions StaticOptions => null!;
        public DerivedOptions Derived => DerivedOptions.Default;
        public Container() { }
        public Container(SyntaxToken token) { }
    }
    public class OtherNode { }
    public static class DerivedExtensions {
        public static int Kind(this SyntaxNode node) => 1;
        public static int Kind(this SyntaxToken token) => 2;
        public static int Kind(this OtherNode other) => 3;
        public static int OwnExt(this DerivedOptions opts) => 4;
        public static SyntaxToken Read(this Holder h) => default;
        public static int Read(this Holder h, int x) => x;
        public static int ConstrainedExt<T>(this Holder h) where T : BaseOptions => 3;
        public static SyntaxToken ReadStruct<T>(this T x) where T : struct => default;
        public static SyntaxToken ReadDict<T>(this System.Collections.Generic.Dictionary<int, T> d) => default;
        public static SyntaxToken ReadArray<T>(this T[] values) => default;
        public static SyntaxToken ReadGrid<T>(this T[,] grid) => default;
        public static SyntaxToken ReadCollectionOfInt<T>(this T value) where T : System.Collections.Generic.ICollection<int> => default;
        public static SyntaxToken ReadDictOfEnumerableObject<T>(this System.Collections.Generic.Dictionary<System.Collections.Generic.IEnumerable<object>, T> d) => default;
        public static SyntaxToken ReadNew<T>(this T value) where T : new() => default;
        public static SyntaxToken ReadObjects(this object[] values) => default;
        public static SyntaxToken ReadObjectGrid(this object[,] grid) => default;
        public static SyntaxToken ReadStringComparer(this System.Collections.Generic.IComparer<string> c) => default;
        public static SyntaxToken ReadIntComparer(this System.Collections.Generic.IComparer<int> c) => default;
        public static SyntaxToken ReadListComparer(this System.Collections.Generic.IComparer<System.Collections.Generic.List<string>> c) => default;
        public static SyntaxToken ReadConstrainedStruct<T>(this Holder h) where T : struct => default;
        public static int Read(this InstanceVsExtHost h) => 1;
        public static int Read(this InstanceVsExtHost h, int x) => x;
        public static int ReadStr(this InstanceVsExtHost h, int n) => n;
        public static SyntaxToken ReadLong(this Holder h, long n) => default;
        public static SyntaxToken ReadParamsLong(this Holder h, params long[] values) => default;
        public static int ConstrainedInstance<T>(this Holder h) => 99;
        public static int ConstrainedWithStr<T>(this Holder h, int n) => n;
        public static int MultiConstrained<T>(this Holder h, int n) => 99;
        public static int RankConstrainedExt<T>(this Holder h, T value) where T : BaseOptions => 1;
        public static int RankConstrainedExt(this Holder h, object value) => 2;
        public static int ReadRanked(this Holder h, object x) => 1;
        public static SyntaxToken ReadRanked(this Holder h, string x) => default;
        public static int ReadRef(this InstanceVsExtHost h, ref int n) => n;
        public static int ReadInt(this InstanceVsExtHost h, object? x) => 1;
        public static SyntaxToken ReadDependentTuple<T, U>(this System.Tuple<T, U> pair) where T : U => default;
        public static int TakeClassExt<T>(this Holder h) where T : class => 3;
        public static T Echo<T>(this T value) => value;
        extension(PropFieldLeaf leaf) {
            public int P => 99;
        }
    }
    public class GenericWithMissingConstraint<T> where T : BaseOptions { }
    public class Standalone {
        public static int Add(int a, int b) => a + b;
    }
}`, CSharpParseOptions.Default.WithLanguageVersion(LanguageVersion.Preview))},
                bclReferences.Append(MetadataReference.CreateFromFile(depPath)),
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
            )
            {
                using let stream = File.Create(refPath)
                let emitted = refCompilation.Emit(stream)
                Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
            }
            return (depPath, refPath)
        }

        private func CompileCSharp15Fixture(
            directory string,
            assemblyName string,
            source string,
            extraReferences[]string
        ) string {
            let srcPath = Path.Combine(directory, assemblyName + ".cs")
            let outPath = Path.Combine(directory, assemblyName + ".dll")
            let rspPath = Path.Combine(directory, assemblyName + ".rsp")
            File.WriteAllText(srcPath, source)
            let rsp = System.Text.StringBuilder()
            rsp.AppendLine("/nologo")
            rsp.AppendLine("/target:library")
            rsp.AppendLine("/langversion:15")
            rsp.AppendLine("/nullable:enable")
            rsp.AppendLine("/deterministic")
            rsp.AppendLine("/out:\"" + outPath + "\"")
            for reference in ReferenceResolver.HostTrustedPlatformAssemblyPaths() {
                rsp.AppendLine("/r:\"" + reference + "\"")
            }
            for extra in extraReferences {
                rsp.AppendLine("/r:\"" + extra + "\"")
            }
            rsp.AppendLine("\"" + srcPath + "\"")
            File.WriteAllText(rspPath, rsp.ToString())
            let cscDll = FindCSharp15Compiler()
            let psi = System
                .Diagnostics
                .ProcessStartInfo("dotnet", "\"" + cscDll + "\" @\"" + rspPath + "\""){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                WorkingDirectory = directory
            }
            using let proc = System.Diagnostics.Process.Start(psi)!!
            let stdoutTask = proc.StandardOutput.ReadToEndAsync()
            let stderrTask = proc.StandardError.ReadToEndAsync()
            Assert.True(proc.WaitForExit(30000), "csc.dll timed out")
            let output = stdoutTask.GetAwaiter().GetResult() + stderrTask.GetAwaiter().GetResult()
            Assert.True(proc.ExitCode == 0 && File.Exists(outPath), "C# 15 fixture failed:\n" + output)
            return outPath
        }

        private func FindCSharp15Compiler() string {
            let psi = System
                .Diagnostics
                .ProcessStartInfo("dotnet", "--list-sdks"){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            }
            using let proc = System.Diagnostics.Process.Start(psi)!!
            let output = proc.StandardOutput.ReadToEnd()
            Assert.True(proc.WaitForExit(15000))
            var bestPath string? = nil
            for rawLine in output.Split('\n') {
                let line = rawLine.Trim()
                let bracket = line.IndexOf('[')
                let close = line.LastIndexOf(']')
                if bracket <= 0 || close <= bracket {
                    continue
                }
                let version = line.Substring(0, bracket).Trim()
                let sdkRoot = line.Substring(bracket + 1, close - bracket - 1).Trim()
                let candidate = Path.Combine(sdkRoot, version, "Roslyn", "bincore", "csc.dll")
                if File.Exists(candidate) {
                    if version.StartsWith("11.", StringComparison.Ordinal) {
                        return candidate
                    }
                    bestPath = candidate
                }
            }
            Assert.True(bestPath != nil, "Could not locate csc.dll from `dotnet --list-sdks`:\n" + output)
            return bestPath!!
        }

        private func RunDriver(args[]string)(ExitCode int32, Stdout string, Stderr string) {
            using let outWriter = StringWriter()
            using let errWriter = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(outWriter)
            Console.SetError(errWriter)
            var exitCode int32
            try {
                exitCode = Program.Main(args)
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            return (exitCode, outWriter.ToString(), errWriter.ToString())
        }
    }
}
