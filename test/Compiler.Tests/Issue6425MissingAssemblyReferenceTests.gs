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

/// Tests for issue #6425: when a referenced assembly depends on types in an
/// unreferenced assembly, binding must report located GS0647 diagnostics
/// (mirroring Roslyn's CS0012) and continue binding the rest of the compilation
/// rather than throwing out of GetDiagnostics() or aborting gsc with GS9997.
@Collection("ConsoleOutput")
open class Issue6425MissingAssemblyReferenceTests : IDisposable {
    private let scratchDir string

    init() {
        scratchDir = Path.Combine(AppContext.BaseDirectory, "gs6425-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(scratchDir)
    }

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
    func LibraryHost_MissingBaseType_ExtensionFallback_ReportsLocatedGS0647_AndBindsRestOfCompilation() {
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `package Repro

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
        using let resolver = ReferenceResolver.WithReferences([]string{refPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "Repro.gs"))
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        Assert.NotEmpty(diagnostics)
        Assert.DoesNotContain(diagnostics, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        let missing = Assert.Single(diagnostics, (d GSharpDiagnostic) -> d.Id == "GS0647")
        Assert.Equal("Repro.gs", missing.Location.FileName)
        Assert.Equal(7, missing.Location.StartLine)
        Assert.Contains("BaseOptions", missing.Message, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", missing.Message, StringComparison.Ordinal)
        // Rest of the compilation still binds normally.
        let other = Assert.Single(diagnostics, (d GSharpDiagnostic) -> d.Id != "GS0647")
        Assert.Equal(12, other.Location.StartLine)
    }

    @Fact
    func LibraryHost_RoslynCSharpWithoutCommon_ReportsLocatedGS0647_AndNeverThrows() {
        let csharpDllPath = typeof(CSharpParseOptions).Assembly.Location
        let source = `package Repro

import System
import Microsoft.CodeAnalysis.CSharp

public shared class Probe {
    public func ParseOptionsKind() object {
        let o = CSharpParseOptions.Default
        return o.Kind()
    }

    public func TokenFactory() object {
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
            (d GSharpDiagnostic) -> d.Location.StartLine == 8 &&
                d.Message.Contains("ParseOptions", StringComparison.Ordinal) &&
                d.Message.Contains("Microsoft.CodeAnalysis", StringComparison.Ordinal)
        )
        Assert.Contains(
            gs0647,
            (d GSharpDiagnostic) -> d.Location.StartLine == 12 &&
                d.Message.Contains("SyntaxToken", StringComparison.Ordinal) &&
                d.Message.Contains("Microsoft.CodeAnalysis", StringComparison.Ordinal)
        )
    }

    @Fact
    func Driver_MissingBaseType_ReportsLocatedGS0647_NotGS9997_AndUntouchedCodeStillCompiles() {
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let badSourcePath = Path.Combine(scratchDir, "Repro.gs")
        let badOutPath = Path.Combine(scratchDir, "Repro.dll")
        File.WriteAllText(badSourcePath, `package Repro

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
        let (exitCode, stdout, stderr) = RunDriver([]string{badSourcePath, "/r:" + refPath, "/out:" + badOutPath})
        let combined = stdout + stderr
        Assert.NotEqual(0, exitCode)
        Assert.DoesNotContain("GS9997", combined, StringComparison.Ordinal)
        Assert.Contains("GS0647", combined, StringComparison.Ordinal)
        Assert.Contains("Repro.gs(9,", combined, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", combined, StringComparison.Ordinal)

        // Healthy code that does not touch the missing dependency still compiles cleanly.
        let goodSourcePath = Path.Combine(scratchDir, "Healthy.gs")
        let goodOutPath = Path.Combine(scratchDir, "Healthy.dll")
        File.WriteAllText(goodSourcePath, `package Healthy

import DirectRef

public shared class Program {
    public func Run() int32 -> Standalone.Add(1, 2)
}
`)
        let (goodExit, goodOut, goodErr) = RunDriver(
            []string{goodSourcePath, "/target:library", "/r:" + refPath, "/out:" + goodOutPath}
        )
        let goodCombined = goodOut + goodErr
        Assert.Equal(0, goodExit)
        Assert.True(File.Exists(goodOutPath), goodCombined)
        Assert.DoesNotContain("GS0647", goodCombined, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9997", goodCombined, StringComparison.Ordinal)
    }

    @Fact
    func TransitiveMissingInterface_TypeForwarder_AndHomonymousAssembly_ReportExactMissingAssembly() {
        let bclRefs = BclMetadataReferences()
        // 1. Transitive missing interface: IOuter : IIntermediate : IMissing -> names IMissing.
        let deepMissingPath = EmitCSharp(
            "DeepMissing6425",
            "namespace DeepMissing { public interface IMissing { int Go(); } }",
            bclRefs
        )
        let midPath = EmitCSharp(
            "MidIface6425",
            "using DeepMissing; namespace MidIface { public interface IIntermediate : IMissing { } }",
            bclRefs.Append(MetadataReference.CreateFromFile(deepMissingPath))
        )
        let outerPath = EmitCSharp(
            "OuterIface6425",
            "using MidIface; namespace OuterIface { public interface IOuter : IIntermediate { } }",
            bclRefs
                .Append(MetadataReference.CreateFromFile(deepMissingPath))
                .Append(MetadataReference.CreateFromFile(midPath))
        )
        using let ifaceResolver = ReferenceResolver.WithReferences([]string{midPath, outerPath})
        let ifaceSource = `package Probe
import OuterIface
public shared class P {
    public func UseOuter(o IOuter) int32 -> o.MissingMember()
}
`
        let ifaceDiags = GSharpCompilation(
            ifaceResolver,
            GSharpSyntaxTree.Parse(SourceText.From(ifaceSource, "Iface.gs"))
        ){IsLibrary = true}.GetDiagnostics()
        let ifaceMissing = Assert.Single(ifaceDiags, (d GSharpDiagnostic) -> d.Id == "GS0647")
        Assert.Equal(3, ifaceMissing.Location.StartLine)
        Assert.Contains("IMissing", ifaceMissing.Message, StringComparison.Ordinal)
        Assert.Contains("DeepMissing6425", ifaceMissing.Message, StringComparison.Ordinal)

        // 2. Type-forwarded missing type: Facade forwards ForwardedToken to Impl -> reports Impl, not Facade.
        let implPath = EmitCSharp(
            "ForwardImpl6425",
            "[assembly: System.Reflection.AssemblyVersion(\"4.0.0.0\")] namespace Fwd { public struct ForwardedToken { } }",
            bclRefs
        )
        let facadePath = EmitCSharp(
            "ForwardFacade6425",
            "[assembly: System.Runtime.CompilerServices.TypeForwardedTo(typeof(Fwd.ForwardedToken))]",
            bclRefs.Append(MetadataReference.CreateFromFile(implPath))
        )
        let fwdConsumerPath = EmitCSharp(
            "ForwardConsumer6425",
            "using Fwd; namespace FwdUse { public sealed class Api { public static ForwardedToken Make() => default; } }",
            bclRefs
                .Append(MetadataReference.CreateFromFile(facadePath))
                .Append(MetadataReference.CreateFromFile(implPath))
        )
        using let fwdResolver = ReferenceResolver.WithReferences([]string{facadePath, fwdConsumerPath})
        let fwdSource = `package Probe
import FwdUse
public shared class P {
    public func Call() object -> Api.Make()
}
`
        let fwdDiags = GSharpCompilation(fwdResolver, GSharpSyntaxTree.Parse(SourceText.From(fwdSource, "Fwd.gs"))){
            IsLibrary = true
        }.GetDiagnostics()
        let fwdMissing = Assert.Single(fwdDiags, (d GSharpDiagnostic) -> d.Id == "GS0647")
        Assert.Equal(3, fwdMissing.Location.StartLine)
        Assert.Contains("ForwardedToken", fwdMissing.Message, StringComparison.Ordinal)
        Assert.Contains("ForwardImpl6425", fwdMissing.Message, StringComparison.Ordinal)

        // 3. Homonymous type in an unrelated assembly must NOT mask MissingDep6425.
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let homonymousPath = EmitCSharp(
            "OtherDep6425",
            "namespace MissingDep { public struct SyntaxToken { public int RawKind; } }",
            bclRefs
        )
        using let homResolver = ReferenceResolver.WithReferences([]string{refPath, homonymousPath})
        let homSource = `package Probe
import DirectRef
public shared class P {
    public func Run() object -> DerivedOptions.StaticMakeToken()
}
`
        let homDiags = GSharpCompilation(homResolver, GSharpSyntaxTree.Parse(SourceText.From(homSource, "Hom.gs"))){
            IsLibrary = true
        }.GetDiagnostics()
        let homMissing = Assert.Single(homDiags, (d GSharpDiagnostic) -> d.Id == "GS0647")
        Assert.Contains("SyntaxToken", homMissing.Message, StringComparison.Ordinal)
        Assert.Contains("MissingDep6425", homMissing.Message, StringComparison.Ordinal)
    }

    @Fact
    func AccessibleUnloadableMembers_ReportGS0647_WhileWrongArityAndPrivateKeepOrdinaryDiagnostics() {
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `package Probe

import DirectRef

public shared class P {
    public func MissingProp(leaf PropFieldLeaf) object -> leaf.P
    public func MissingField(leaf PropFieldLeaf) object -> leaf.F
    public func PrivateShadowKeepsBase(leaf PropFieldLeaf) int32 -> leaf.PrivHidden
    public func PrivatePropKeepsGS0158(h PrivateAndArityHost) object -> h.Secret
    public func WrongArityKeepsGS0159(h PrivateAndArityHost) object -> h.TakeOne(1, 2)
    public func MatchingArityReportsGS0647(h PrivateAndArityHost) object -> h.TakeOne(1)
    public func MatchingOptionalCtor() object -> OptionalMissingCtor(1)
    public func StructZeroInit() StructWithMissingCtor -> StructWithMissingCtor()
    public func MissingIndexerRead(leaf ParamShadowLeaf) object -> leaf[0]
    public func MissingIndexerWrite(leaf ParamShadowLeaf) {
        leaf[0] = nil
    }
    public func MissingExtRead(h Holder) object -> h.ReadMissing()
    public func WrongArityExtKeepsGS0159(h Holder) object -> h.ReadMissing(1, 2)
    public func HealthyExtWorks(h Holder) int32 -> h.HealthyExt()
    public func UnloadableInstanceBeatsExt(h InstanceVsExtHost) object -> h.Read()
    public func DifferentArityAllowsExt(h InstanceVsExtHost) int32 -> h.Read(5)
    public func DerivedShadowBeatsBase(leaf ShadowingMissingLeaf) object -> leaf.Shadowed()
    public func UnshadowedBaseOverload(leaf ShadowingMissingLeaf) int32 -> leaf.Shadowed(5)
    public func OwnMethodWorks() int32 -> DerivedOptions.Default.OwnMethod()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{refPath})
        let compilation = GSharpCompilation(resolver, GSharpSyntaxTree.Parse(SourceText.From(source, "Members.gs"))){
            IsLibrary = true
        }
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        // 0-based lines that MUST report GS0647:
        for expectedLine in[]int32{5, 6, 10, 11, 13, 15, 17, 20, 22} {
            Assert.Contains(
                errors,
                (d GSharpDiagnostic) -> d.Id == "GS0647" &&
                    d.Location.StartLine == expectedLine &&
                    d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
            )
        }
        // Private property -> GS0158 (NOT GS0647).
        Assert.Contains(errors, (d GSharpDiagnostic) -> d.Id == "GS0158" && d.Location.StartLine == 8)
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Id == "GS0647" && d.Location.StartLine == 8)
        // Wrong-arity calls to unloadable instance & extension methods -> GS0159 (NOT GS0647).
        for wrongArityLine in[]int32{9, 18} {
            Assert.Contains(errors, (d GSharpDiagnostic) -> d.Id == "GS0159" && d.Location.StartLine == wrongArityLine)
            Assert.DoesNotContain(
                errors,
                (d GSharpDiagnostic) -> d.Id == "GS0647" && d.Location.StartLine == wrongArityLine
            )
        }
        // Healthy lines must have ZERO errors.
        for healthyLine in[]int32{7, 12, 19, 21, 23, 24} {
            Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Location.StartLine == healthyLine)
        }
    }

    /// The type has a constructor whose parameter type is in an assembly that was not supplied. So a bare `default` is
    /// an argument, and not a conversion to the zero value of the type, also when the constructor takes two arguments.
    /// @param call The name in the call.
    /// @param id The only diagnostic.
    @Theory
    @InlineData("StructWithMissingCtor", "GS0647")
    @InlineData("DirectRef.StructWithMissingCtor", "GS0647")
    @InlineData("DirectRef.StructWithMissingPairCtor", "GS0267")
    func BareDefault_ForAnUnloadableConstructor_HasOneError(call string, id string) {
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = "package Probe\nimport DirectRef\nfunc Make() object -> ${call}(default)\n"
        using let resolver = ReferenceResolver.WithReferences([]string{refPath})
        let compilation = GSharpCompilation(resolver, GSharpSyntaxTree.Parse(SourceText.From(source, "Default.gs"))){
            IsLibrary = true
        }
        let diagnostic = Assert.Single(compilation.GetDiagnostics())
        Assert.Equal(id, diagnostic.Id)
        Assert.Equal(2, diagnostic.Location.StartLine)
    }

    @Fact
    func FriendAssemblyInternalUnloadableShadow_BlocksBaseForFriend_AndNotForNonFriend() {
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `package Probe
import DirectRef
public shared class P {
    public func Call(leaf InternalShadowLeaf) object -> leaf.M()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{refPath})
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source, "Friend.gs"))
        let friendComp = GSharpCompilation(resolver, tree){IsLibrary = true, AssemblyName = "FriendConsumer6425"}
        let friendMissing = Assert.Single(
            friendComp.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError),
            (d GSharpDiagnostic) -> d.Id == "GS0647"
        )
        Assert.Equal(3, friendMissing.Location.StartLine)

        let nonFriendComp = GSharpCompilation(resolver, tree){IsLibrary = true, AssemblyName = "OtherConsumer6425"}
        Assert.Empty(nonFriendComp.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError))
    }

    @Fact
    func GenericConstraints_AndTypeArgumentsWithMissingBase_ReportLocatedGS0647() {
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `package Probe

import System
import DirectRef

public class BadClass : OpenDerivedOptions { }
public interface BadIface : IDerivedContract { }

public shared class P {
    public func TypeConstraint(x GenericWithMissingConstraint[string]?) int32 -> 0
    public func WeakRefOverMissingBase(w WeakReference[DerivedOptions]?) int32 -> 0
    public func StaticConstraint() int32 -> Holder.ConstrainedStatic[string]()
    public func InstanceConstraint(h Holder) int32 -> h.ConstrainedInstance[string]()
    public func ExtConstraint(h Holder) int32 -> h.ConstrainedExt[string]()
    public func ClassConstraintMissingBase(h Holder) int32 -> Holder.TakeClass[DerivedOptions]()
    public func HealthyClassConstraint(h Holder) int32 -> Holder.TakeClass[string]()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{refPath})
        let compilation = GSharpCompilation(resolver, GSharpSyntaxTree.Parse(SourceText.From(source, "Generics.gs"))){
            IsLibrary = true
        }
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        for expectedLine in[]int32{5, 6, 9, 10, 11, 12, 13, 14} {
            Assert.Contains(
                errors,
                (d GSharpDiagnostic) -> d.Id == "GS0647" &&
                    d.Location.StartLine == expectedLine &&
                    d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
            )
        }
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 15)
    }

    /// ADR-0217: a declaration that only names a class with a missing base compiles, with the advisory GS9100.
    @Theory
    @InlineData("public func Run[T OpenDerivedOptions](value T) { }")
    @InlineData("public func Run[T OpenDerivedOptions?](value T) { }")
    @InlineData("public func Run[T OpenDerivedOptions, U T](value U) { }")
    @InlineData("public func Run[T OpenDerivedOptions](value T) OpenDerivedOptions -> value")
    @InlineData("public open class Holder[T OpenDerivedOptions] { }")
    @InlineData("public struct Holder[T OpenDerivedOptions] { }")
    @InlineData("public interface Holder[T OpenDerivedOptions] { }")
    @InlineData("public class Host { public func Run[T OpenDerivedOptions](value T) { } }")
    @InlineData("public delegate Handler[T OpenDerivedOptions](value T);")
    @InlineData("public func Use[T OpenDerivedOptions](value T) int32 -> EchoHost.Echo(value)")
    @InlineData(
        "public func Use[T OpenDerivedOptions](value List[Box[T]]) int32 -> ArgConvHost.Pick(value)\npublic open class Box[X] { }"
    )
    @InlineData(
        "public func Use[T OpenDerivedOptions](value IBox[T]) int32 -> ArgConvHost.Pick(value)\npublic interface IBox[X] { }"
    )
    @InlineData("public func Use[T OpenDerivedOptions](value () -> T) int32 -> ArgConvHost.Pick(value)")
    @InlineData("public func Use(value () -> LeafDerivedOptions) int32 -> ArgConvHost.Pick(value)")
    @InlineData("public func Use[T OpenDerivedOptions](value List[T]) int32 -> ArgConvHost.Pick(value)")
    @InlineData("public func Use[T OpenDerivedOptions](value []T) int32 -> ArgConvHost.Pick(value)")
    @InlineData("public func Use[T OpenDerivedOptions](value System.Func[T]) int32 -> ArgConvHost.Pick(value)")
    @InlineData("public func Use(value List[LeafDerivedOptions]) int32 -> ArgConvHost.Pick(value)")
    @InlineData("public func Use(value List[LeafDerivedOptions]) string -> string.Format(\"{0}\", value)")
    @InlineData(
        "public func Use[T OpenDerivedOptions](value Bag[T]) string -> string.Format(\"{0}\", value)\npublic open class Bag[X] : List[X] { }"
    )
    @InlineData(
        "public func Use[T OpenDerivedOptions](value Bag[T]) int32 -> ArgConvHost.Pick(value)\npublic open class Bag[X] : List[X] { }"
    )
    @InlineData("public func Use[T LeafDerivedOptions](value T) int32 -> BoundedHost.PickNever(value)")
    @InlineData("import System.Linq\npublic func Use[T OpenDerivedOptions](value List[T]) int32 -> value.Count()")
    @InlineData("import System.Linq\npublic func Use[T OpenDerivedOptions](value List[T]) int32 -> value.Count[T]()")
    @InlineData("import System.Linq\npublic func Use[T OpenDerivedOptions](value []T) int32 -> value.Count()")
    @InlineData(
        "import System.Linq\npublic func Use[T OpenDerivedOptions](value List[T]) { value.Select((item T) -> 1) }"
    )
    @InlineData("public func Use[T OpenDerivedOptions](value List[T]) int32 -> BoundedHost.PickQueue(value)")
    @InlineData("public func Use(value List[LeafDerivedOptions]) int32 -> BoundedHost.PickQueue(value)")
    @InlineData("public func Use[T LeafDerivedOptions](value T) int32 -> BoundedHost.CountAll(value)")
    @InlineData("public func Use(value LeafDerivedOptions) int32 -> BoundedHost.CountAll(value)")
    @InlineData("public func Use[T LeafDerivedOptions](value T) int32 -> BoundedHost.PickUnused(value)")
    @InlineData("public func Use(value LeafDerivedOptions) int32 -> BoundedHost.PickNever(value)")
    @InlineData("public func Use[T LeafDerivedOptions](value T) int32 -> BoundedHost.PickNever(value: value)")
    @InlineData("public func Use[T LeafDerivedOptions](value T) int32 -> BoundedHost.PickNeverAny(value, value)")
    @InlineData(
        "public func Run[T OpenDerivedOptions](value T) { }\npublic func Use(value OpenDerivedOptions) { Run(value) }"
    )
    func ClassWithMissingBase_AsBound_Compiles(declaration string) {
        AssertCompiles(declaration)
    }

    /// A call compiles when the missing base of the result cannot change its overload: another part of the delegate
    /// already decides, or the result converts with every base, or with none.
    @Theory
    @InlineData("public func Use(value () -> LeafDerivedOptions) int32 -> ResultHost.PickInt(value)")
    @InlineData("public func Use(value () -> LeafDerivedOptions) int32 -> ResultHost.PickArity(value)")
    @InlineData("public func Use(value () -> LeafDerivedOptions) int32 -> ResultHost.PickAction(value)")
    @InlineData("public func Use(value (int32) -> LeafDerivedOptions) int32 -> ResultHost.PickParameter(value)")
    @InlineData("public func Use(value () -> LeafDerivedOptions) int32 -> ResultHost.PickArray(value)")
    @InlineData("public func Use[T LeafDerivedOptions](value () -> T) int32 -> ResultHost.PickArray(value)")
    @InlineData("public func Use(value () -> LeafDerivedOptions) int32 -> ResultHost.PickMaker(value)")
    @InlineData("public func Use(value () -> OpenDerivedOptions) int32 -> ResultHost.PickMaker(value)")
    @InlineData("public func Use[T IDerivedDisposableArg](value () -> T) int32 -> ResultHost.Pick(value)")
    @InlineData("public func Use(value LeafDerivedOptions) int32 -> ResultHost.Pick(() -> value)")
    @InlineData("public func Use(value () -> OpenDerivedOptions) int32 -> ResultHost.PickInt(value)")
    @InlineData("public func Use(value () -> OpenDerivedOptions) int32 -> ResultHost.PickArity(value)")
    @InlineData("public func Use(value () -> OpenDerivedOptions) int32 -> ResultHost.PickAction(value)")
    @InlineData("public func Use(value (int32) -> OpenDerivedOptions) int32 -> ResultHost.PickParameter(value)")
    @InlineData("public func Use[T LeafDerivedOptions](value () -> T) int32 -> ResultHost.PickLeaf(value)")
    @InlineData("public func Use[T LeafDerivedOptions](value () -> T) int32 -> ResultHost.OnlyLeaf(value)")
    @InlineData("public func Use[T LeafDerivedOptions](value () -> T) int32 -> ResultHost.OnlyLeaves(value, value)")
    @InlineData("public func Use(value () -> List[LeafDerivedOptions]) int32 -> ResultHost.Pick(value)")
    @InlineData("public func Use(value () -> []LeafDerivedOptions) int32 -> ResultHost.Pick(value)")
    @InlineData("public func Use[T LeafDerivedOptions](value () -> List[T]) int32 -> ResultHost.Pick(value)")
    @InlineData("public func Use[T LeafDerivedOptions](value () -> []T) int32 -> ResultHost.Pick(value)")
    @InlineData(
        "public func Use(value () -> IEnumerable[IEnumerable[LeafDerivedOptions]]) int32 -> ResultHost.PickSeq(value)"
    )
    @InlineData("public func Use(value () -> IEnumerable[LeafDerivedOptions]) int32 -> ResultHost.OnlyObjects(value)")
    @InlineData("public func Use(value () -> []LeafDerivedOptions) int32 -> ResultHost.OnlyObjects(value)")
    @InlineData("public func Use(value () -> List[LeafDerivedOptions]) int32 -> ResultHost.OnlyObjects(value)")
    @InlineData("public func Use(value () -> List[List[LeafDerivedOptions]]) int32 -> ResultHost.OnlyObjects(value)")
    @InlineData(
        "public func Use(value () -> Dictionary[string, LeafDerivedOptions]) int32 -> ResultHost.PickSeq(value)"
    )
    @InlineData("public func Use(value () -> IComparer[LeafDerivedOptions]) int32 -> ResultHost.PickComparer(value)")
    @InlineData(
        "public func Use(value () -> System.Action[LeafDerivedOptions]) int32 -> ResultHost.PickConsumer(value)"
    )
    @InlineData(
        "public func Use(value () -> System.Linq.IGrouping[object, LeafDerivedOptions]) int32 -> ResultHost.PickGroup(value)"
    )
    @InlineData(
        "public open class Mine { }\npublic func Use(value () -> System.Linq.IGrouping[Mine, LeafDerivedOptions]) int32 -> ResultHost.PickGroup(value)"
    )
    @InlineData("public func Use(value () -> []LeafDerivedOptions) int32 -> ResultHost.OnlyOpenSeq(value)")
    @InlineData("public func Use(value () -> IEnumerable[LeafDerivedOptions]) int32 -> ResultHost.OnlyOpenSeq(value)")
    @InlineData("public func Use(value () -> List[LeafDerivedOptions]) int32 -> ResultHost.OnlyOpenSeq(value)")
    @InlineData("public func Use(value () -> List[LeafDerivedOptions]) int32 -> ResultHost.OnlyOpenSeqs(value, value)")
    @InlineData(
        "public func Use(value () -> IComparer[OpenDerivedOptions]) int32 -> ResultHost.OnlyLeafComparer(value)"
    )
    @InlineData(
        "public func Use(value () -> System.Action[OpenDerivedOptions]) int32 -> ResultHost.OnlyLeafConsumer(value)"
    )
    @InlineData("public func Use(value () -> IEnumerable[LeafDerivedOptions]) int32 -> ResultHost.PickOpenSeq(value)")
    @InlineData(
        "public func Use[T LeafDerivedOptions](value () -> System.Linq.IGrouping[object, T]) int32 -> ResultHost.PickGroup(value)"
    )
    @InlineData(
        "public func Use(value (OpenDerivedOptions) -> LeafDerivedOptions) int32 -> ResultHost.OnlyLeafInput(value)"
    )
    @InlineData("public func Use(value () -> LeafDerivedOptions) int32 -> ResultHost.OnlyOpen(value)")
    @InlineData(
        "public func Use(value () -> IEnumerable[LeafDerivedOptions]) int32 -> ResultHost.OnlyOpenOrObjects(value)"
    )
    @InlineData("public func Use[T LeafDerivedOptions](value () -> sequence[T]) int32 -> ResultHost.OnlyOpenSeq(value)")
    @InlineData("public func Use(value () -> []LeafDerivedOptions) int32 -> ResultHost.OnlyOpenOrObjects(value)")
    @InlineData("public func Use(value []() -> OpenDerivedOptions) int32 -> ResultHost.PickInt(value)")
    @InlineData("public func Use(value System.Action[System.IDisposable]) int32 -> ResultHost.PickInt(value)")
    @InlineData("public func Use(value () -> (() -> LeafDerivedOptions)) int32 -> ResultHost.PickInt(value)")
    @InlineData("public func Use(value () -> IComparer[OpenDerivedOptions]) int32 -> ShapeHost.PickLeafCmp(value)")
    @InlineData("public func Use(value (OpenDerivedOptions) -> LeafDerivedOptions) int32 -> ResultHost.PickInt(value)")
    @InlineData("public func Use(value () -> LeafDerivedOptions) int32 -> ResultHost.PickInt(value)")
    @InlineData("public func Use(value () -> int32, host IndexHost) int32 -> host[value]")
    @InlineData(
        "public func Use[T LeafDerivedOptions](value () -> IEnumerable[T]) int32 -> ResultHost.OnlyOpenSeq(value)"
    )
    @InlineData("public func Use(value () -> LeafDerivedOptions?) int32 -> ResultHost.OnlyOpen(value)")
    func FunctionValue_WithDecidedResult_Compiles(declaration string) {
        AssertCompiles(declaration)
    }

    /// A type parameter with only a `class` bound never converts to a class or to its sequence, whatever the base of
    /// that class is. The overload for `object` is the only one, as in C#.
    @Theory
    @InlineData("public func Use[T class](value T) int32 -> ShapeHost.PickLeaf(value)")
    @InlineData("public func Use[T class](value T?) int32 -> ShapeHost.PickLeaf(value)")
    @InlineData("public func Use[T class](value T) int32 -> ShapeHost.PickLeafFunc(value)")
    @InlineData("public func Use[T class](value T) int32 -> ShapeHost.PickLeafConsumer(value)")
    @InlineData("public func Use[T class](value T) int32 -> ShapeHost.PickLeafItems(value)")
    @InlineData("public func Use[T class](value () -> T) int32 -> ShapeHost.PickLeafFunc(value)")
    @InlineData("public func Use[T class](value []T) int32 -> ShapeHost.PickLeafItems(value)")
    @InlineData("public func Use[T class](value IEnumerable[T]) int32 -> ShapeHost.PickLeafItems(value)")
    func ClassBoundTypeParameter_Compiles(declaration string) {
        AssertCompiles(declaration)
    }

    private func AssertCompiles(declaration string) {
        let (exitCode, output) = CompileLibraryWithMissingDependency(declaration)
        Assert.True(exitCode == 0, output)
        Assert.DoesNotContain("error", output, StringComparison.Ordinal)
        Assert.Contains("warning GS9100", output, StringComparison.Ordinal)
    }

    /// Whether the class reaches `IDisposable` or `IEnumerable<int>` is unknown without its base, so the overload for
    /// `object` must not be chosen silently. The rows with `DisposableItems` and `Duo` are refused as in C# (CS0012), although
    /// G# chooses `object` for them with every assembly too: the search does not know that rule.
    @Theory
    @InlineData("public func Use[T OpenDerivedOptions](value T) int32 -> ArgConvHost.Pick(value)")
    @InlineData("public func Use[T OpenDerivedOptions?](value T) int32 -> ArgConvHost.Pick(value)")
    @InlineData("public func Use[T OpenDerivedOptions, U T](value U) int32 -> ArgConvHost.Pick(value)")
    @InlineData("public func Use[T LeafDerivedOptions](value T) int32 -> ArgConvHost.Pick(value)")
    @InlineData("public func Use[T IDerivedDisposableArg](value T) int32 -> ArgConvHost.Pick(value)")
    @InlineData("public func Use[T OpenDerivedOptions](value []T) int32 -> CovariantHost.PickSeq(value)")
    @InlineData("public func Use[T LeafDerivedOptions](value []T) int32 -> CovariantHost.PickSeq(value)")
    @InlineData("public func Use[T OpenDerivedOptions](value IEnumerable[T]) int32 -> CovariantHost.PickSeq(value)")
    @InlineData("public func Use[T OpenDerivedOptions](value T) int32 -> BoundedHost.Pick(value)")
    @InlineData("public func Use[T OpenDerivedOptions](value T) int32 -> BoundedHost.PickClass(value)")
    @InlineData("public func Use[T OpenDerivedOptions](value T) int32 -> BoundedHost.PickAny(value, value)")
    @InlineData("public func Use[T OpenSeqOptions](value T) int32 -> SeqInferHost.Pick(value)")
    @InlineData("public func Use[T OpenDerivedOptions](value T) CtorArgHost -> CtorArgHost(value)")
    @InlineData(
        "public func Use[U OpenDerivedOptions, T IEnumerable[U]](value T) int32 -> CovariantHost.PickSeq(value)"
    )
    @InlineData(
        "public func Use[T OpenDerivedOptions](value Bag[T]) int32 -> CovariantHost.PickSeq(value)\npublic open class Bag[X] : List[X] { }"
    )
    @InlineData(
        "public func Use[T OpenDerivedOptions](value Node[T]) int32 -> CovariantHost.PickSeq(value)\npublic interface Node[X] : System.IEquatable[Node[Node[X]]], IEnumerable[X] { }"
    )
    @InlineData("public func Use[T OpenSeqOptions](value T) int32 -> BoundedHost.PickNumbers(value)")
    @InlineData("public func Use[T LeafDerivedOptions](value T) int32 -> BoundedHost.PickItem(items: value, tag: 1)")
    @InlineData("public func Use[T LeafDerivedOptions](value List[T]) int32 -> BoundedHost.PickDeep(value)")
    @InlineData("public func Use[T LeafDerivedOptions](value []T) int32 -> BoundedHost.PickWrapped(value)")
    @InlineData(
        "public func Use[T LeafDerivedOptions](value Duo[T]) int32 -> BoundedHost.PickNested(value)\npublic open class Bag[X] : List[X] { }\npublic interface Duo[X] : System.IEquatable[Bag[int32]], IEnumerable[Bag[X]] { }"
    )
    @InlineData("public func Use(value []LeafDerivedOptions) int32 -> CovariantHost.PickSeq(value)")
    @InlineData("public func Use(value []LeafDerivedOptions) int32 -> ResultHost.PickSeqs(value, value)")
    @InlineData("public func Use(value () -> LeafDerivedOptions) int32 -> ResultHost.Pick(value)")
    @InlineData("public func Use(value () -> LeafDerivedOptions) int32 -> ResultHost.Only(value)")
    @InlineData("public func Use(value () -> LeafDerivedOptions) int32 -> ResultHost.PickAny(value, value)")
    @InlineData("public func Use(value () -> OpenDerivedOptions) int32 -> ResultHost.Pick(value)")
    @InlineData("public func Use(value () -> OpenDerivedOptions) int32 -> ResultHost.Only(value)")
    @InlineData("public func Use(value () -> OpenDerivedOptions) int32 -> ResultHost.PickAny(value, value)")
    @InlineData("public func Use[T LeafDerivedOptions](value () -> T) int32 -> ResultHost.Pick(value)")
    @InlineData("public func Use[T OpenDerivedOptions](value () -> T) int32 -> ResultHost.Pick(value)")
    @InlineData("public func Use(value () -> List[LeafDerivedOptions]) int32 -> ResultHost.PickSeq(value)")
    @InlineData("public func Use(value () -> []LeafDerivedOptions) int32 -> ResultHost.PickSeq(value)")
    @InlineData("public func Use(value () -> []LeafDerivedOptions) int32 -> ResultHost.PickArray(value)")
    @InlineData("public func Use(value (object) -> LeafDerivedOptions) int32 -> ResultHost.PickInput(value)")
    @InlineData("public func Use(value (object) -> LeafDerivedOptions) int32 -> ResultHost.OnlyInput(value)")
    @InlineData(
        "public func Use(value (OpenDerivedOptions) -> LeafDerivedOptions) int32 -> ResultHost.PickInput(value)"
    )
    @InlineData(
        "public func Use(value (OpenDerivedOptions) -> LeafDerivedOptions) int32 -> ResultHost.OnlyInput(value)"
    )
    @InlineData("public func Use(value () -> []LeafDerivedOptions) int32 -> ResultHost.PickList(value)")
    @InlineData(
        "public func Use[T LeafDerivedOptions](value () -> System.Linq.IGrouping[T, string]) int32 -> ResultHost.PickGroup(value)"
    )
    @InlineData("public func Use[T LeafDerivedOptions](value () -> sequence[T]) int32 -> ResultHost.PickSeq(value)")
    @InlineData(
        "public func Use[T LeafDerivedOptions](value () -> IEnumerable[System.Linq.IGrouping[T, string]?]) int32 -> ResultHost.PickGroups(value)"
    )
    @InlineData("public func Use(value OpenSeqOptions) int32 -> ResultHost.PickAll(value, value)")
    @InlineData("public func Use(value OpenSeqOptions) int32 -> ResultHost.OnlyAll(value, value)")
    @InlineData("public func Use(value LeafSeqOptions) int32 -> ResultHost.PickAllOpen(value, value)")
    @InlineData("public class Use[T OpenDerivedOptions] : CtorArgHost { public init(value T) : base(value) { } }")
    @InlineData("public class Use : CtorArgHost { public init(value LeafDerivedOptions) : base(value) { } }")
    @InlineData("public func Use(value []() -> LeafDerivedOptions) int32 -> ShapeHost.PickFuncs(value)")
    @InlineData("public func Use(value System.Action[System.IDisposable]) int32 -> ShapeHost.PickLeafConsumer(value)")
    @InlineData("public func Use(value () -> (() -> LeafDerivedOptions)) int32 -> ShapeHost.PickNestedFunc(value)")
    @InlineData("public func Use(value () -> IComparer[System.IDisposable]) int32 -> ShapeHost.PickLeafCmp(value)")
    @InlineData(
        "public func Use(value (System.IDisposable) -> LeafDerivedOptions) int32 -> ShapeHost.PickLeafInput(value)"
    )
    @InlineData("public func Use(value () -> LeafDerivedOptions) int32 -> ShapeHost.PickByIn(value)")
    @InlineData("public func Use(value () -> LeafDerivedOptions, host IndexHost) int32 -> host[value]")
    func ArgumentWithMissingBase_DoesNotChooseObjectSilently(declaration string) {
        let (exitCode, output) = CompileLibraryWithMissingDependency(declaration)
        Assert.NotEqual(0, exitCode)
        Assert.Equal(1, output.Split("error ").Length - 1)
        Assert.Contains("Library.gs(4,", output, StringComparison.Ordinal)
        Assert.Contains("error GS0647", output, StringComparison.Ordinal)
    }

    /// The bound is still enforced: a type that does not derive from the class is rejected once, and nothing else is reported.
    @Fact
    func BoundWithMissingBase_StillRejectsAnUnrelatedTypeArgument() {
        let (exitCode, output) = CompileLibraryWithMissingDependency(
            "public func Run[T OpenDerivedOptions](value T) { }\npublic func Use() { Run[string](\"x\") }"
        )
        Assert.NotEqual(0, exitCode)
        Assert.Equal(1, output.Split("error ").Length - 1)
        Assert.Contains("Library.gs(5,", output, StringComparison.Ordinal)
        Assert.Contains("error GS0152", output, StringComparison.Ordinal)
    }

    @Fact
    func IncompatibleExtensionReceiver_StaticBaseOverload_AndNonInheritedBaseCtor_PreserveHealthyBehavior() {
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `package Probe

import DirectRef

public shared class P {
    public func HealthyIntExt(n int32) int32 -> n.Healthy()
    public func MissingStringExt() object -> "hi".Healthy()
    public func StaticUnshadowedBaseOverload() int32 -> StaticOverloadDerived.M(5)
    public func StaticShadowedZeroArg() object -> StaticOverloadDerived.M()
    public func DerivedCtorWrongArity() object -> CtorDerived(1, 2)
    public func DerivedCtorHealthy() CtorDerived -> CtorDerived()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{refPath})
        let compilation = GSharpCompilation(resolver, GSharpSyntaxTree.Parse(SourceText.From(source, "Round1.gs"))){
            IsLibrary = true
        }
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        // Healthy calls must produce ZERO errors (0-based lines 5, 7, 10).
        for healthyLine in[]int32{5, 7, 10} {
            Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Location.StartLine == healthyLine)
        }
        // Truly broken calls report GS0647 (0-based lines 6, 8).
        for missingLine in[]int32{6, 8} {
            Assert.Contains(
                errors,
                (d GSharpDiagnostic) -> d.Id == "GS0647" &&
                    d.Location.StartLine == missingLine &&
                    d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
            )
        }
        // Derived(1, 2) must NOT report GS0647 for non-inherited Base(int, SyntaxToken); it must report an ordinary overload error (line 9).
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Id == "GS0647" && d.Location.StartLine == 9)
        Assert.Contains(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 9 && d.Id != "GS0647")
    }

    @Fact
    func Round2Regressions_ObjectCtor_StaticExtBarrier_GenericHostConstraint_KeywordNames_AndProtectedStatic() {
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `package Probe

import DirectRef

public class SubProtected : ProtectedMid {
    public func CallProtectedStatic() object -> ProtectedMid.M()
}

public shared class P {
    public func ObjectOptionalCtor(obj object) object -> ObjectOptionalMissingCtor(obj)
    public func StaticExtReadBlocked() object -> StaticExtHost.P
    public func StaticExtWriteBlocked() {
        StaticExtHost.P = nil
    }
    public func GenericStaticExtWriteBlocked() {
        GenericStaticExtHost[int32].P = nil
    }
    public func GenericHostMissingConstraint(h GenericConstraintHost[int32]) int32 -> h.M(1)
    public func KeywordMethod(h KeywordNamedHost) object -> h.func_()
    public func KeywordProp(h KeywordNamedHost) object -> h.let_
    public func KeywordExt(h KeywordNamedHost) object -> h.var_()
    public func OutsideProtectedSeesRoot() int32 -> ProtectedMid.M()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{refPath})
        let compilation = GSharpCompilation(resolver, GSharpSyntaxTree.Parse(SourceText.From(source, "Round2.gs"))){
            IsLibrary = true
        }
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        // 0-based lines that MUST report GS0647:
        // 5: ProtectedMid.M() inside subclass
        // 9: ObjectOptionalMissingCtor(obj)
        // 10: StaticExtHost.P read
        // 12: StaticExtHost.P = nil write
        // 15: GenericStaticExtHost[int32].P = nil write
        // 17: h.M(1) on GenericConstraintHost[int32] vs competing healthy extension
        // 18: h.func_()
        // 19: h.let_
        // 20: h.var_()
        for expectedLine in[]int32{5, 9, 10, 12, 15, 17, 18, 19, 20} {
            Assert.Contains(
                errors,
                (d GSharpDiagnostic) -> d.Id == "GS0647" &&
                    d.Location.StartLine == expectedLine &&
                    d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
            )
        }
        // Outside subclass, ProtectedMid.M() binds cleanly to Root.M() (line 21).
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 21)
    }

    @Fact
    func Round3Regressions_GenericExtensionIncompatibleReceiver_AndInferredArityGates() {
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `package Probe

import System
import DirectRef

public shared class P {
    public func HealthyIntOverGenericStringExt(n int32) int32 -> n.ConstrainedExtPair(1)
    public func MissingStringGenericExt() int32 -> "hi".ConstrainedExtPair(1)
    public func HealthyParamsOverConstrainedGeneric() int32 -> InferredArityHost.Take(1)
    public func MatchingExpandedParamsConstrainedGeneric() int32 -> InferredArityHost.Take(1, 2)
    public func HealthyNormalRecoveryOverExtraRequired() int32 -> InferredArityHost.Map((x int32) -> x)
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{refPath})
        let compilation = GSharpCompilation(resolver, GSharpSyntaxTree.Parse(SourceText.From(source, "Round3.gs"))){
            IsLibrary = true
        }
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        // Healthy calls must produce ZERO errors (0-based lines 6, 8, 10).
        for healthyLine in[]int32{6, 8, 10} {
            Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Location.StartLine == healthyLine)
        }
        // Truly matching constrained calls report GS0647 (0-based lines 7, 9).
        for missingLine in[]int32{7, 9} {
            Assert.Contains(
                errors,
                (d GSharpDiagnostic) -> d.Id == "GS0647" &&
                    d.Location.StartLine == missingLine &&
                    d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
            )
        }
    }

    @Fact
    func Round4Regressions_StaticCompoundBarrier_ShadowedEvent_MethodGroupCapture_AndRecursiveGeneric() {
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `package Probe

import System
import DirectRef

public shared class P {
    public func StaticCompoundBlocked() {
        StaticExtHost.P += 1
        GenericStaticExtHost[int32].P += 1
        StaticExtHost.P++
    }

    public func ShadowedEventBlocked(d EventShadowDerived, b EventShadowBase) {
        d.E += () -> { }
        b.E += () -> { }
    }

    public func MethodGroupCaptureBlocked(leaf ShadowingMissingLeaf) Func[int32] -> leaf.Shadowed

    public func MethodGroupUnshadowedOverload(leaf ShadowingMissingLeaf) Func[int32, int32] -> leaf.Shadowed

    public func RecursiveGenericTerminatesCleanly(n RecursiveNode[int32]) int32 -> n.DoesNotExist()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{refPath})
        let compilation = GSharpCompilation(resolver, GSharpSyntaxTree.Parse(SourceText.From(source, "Round4.gs"))){
            IsLibrary = true
        }
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        // 0-based lines that MUST report GS0647:
        // 7: StaticExtHost.P += 1
        // 8: GenericStaticExtHost[int32].P += 1
        // 9: StaticExtHost.P++
        // 13: d.E += () -> { }
        // 17: leaf.Shadowed -> Func[int32]
        for expectedLine in[]int32{7, 8, 9, 13, 17} {
            Assert.Contains(
                errors,
                (d GSharpDiagnostic) -> d.Id == "GS0647" &&
                    d.Location.StartLine == expectedLine &&
                    d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
            )
        }
        // Healthy lines must have ZERO errors (0-based lines 14 and 19).
        for healthyLine in[]int32{14, 19} {
            Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Location.StartLine == healthyLine)
        }
        // Recursive generic failed lookup terminates with GS0159 (NOT stack overflow, NOT GS0647) (line 21).
        Assert.Contains(errors, (d GSharpDiagnostic) -> d.Id == "GS0159" && d.Location.StartLine == 21)
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Id == "GS0647" && d.Location.StartLine == 21)
    }

    @Fact
    func Round5Regressions_ClosedExtMethodGroup_ProtectedMethodGroup_InstanceCompound_AndPreExtHierarchy() {
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `package Probe

import System
import DirectRef

public class SubInstProtected : ProtectedInstMid {
    public func CaptureProtected() Func[int32] -> this.M
}

public shared class P {
    public func ExtGroupBlockedByInstance(h InstanceVsExtHost) Func[int32] -> h.Read
    public func ExtGroupUnshadowedArity(h InstanceVsExtHost) Func[int32, int32] -> h.Read
    public func ExtGroupBlockedByUnavailableExt(h Holder) Func[object, int32] -> h.ExtGroupPair
    public func OutsideProtectedMethodGroup(mid ProtectedInstMid) Func[int32] -> mid.M
    public func InstanceCompoundBlocked(h InstanceExtPropHost) {
        h.P += 1
        h.P++
    }
    public func MissingBaseBeatsCompetingExtension() int32 -> DerivedOptions.Default.BaseMethod()
    public func OwnMethodStillWorks() int32 -> DerivedOptions.Default.OwnMethod()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{refPath})
        let compilation = GSharpCompilation(resolver, GSharpSyntaxTree.Parse(SourceText.From(source, "Round5.gs"))){
            IsLibrary = true
        }
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        // 0-based lines that MUST report GS0647:
        // 6: this.M -> Func[int32] inside subclass
        // 10: h.Read -> Func[int32] blocked by unavailable instance Read()
        // 12: h.ExtGroupPair -> Func[object, int32] blocked by unavailable matching-arity extension
        // 15: h.P += 1
        // 16: h.P++
        // 18: DerivedOptions.Default.BaseMethod() blocked by missing BaseOptions before competing extension
        for expectedLine in[]int32{6, 10, 12, 15, 16, 18} {
            Assert.Contains(
                errors,
                (d GSharpDiagnostic) -> d.Id == "GS0647" &&
                    d.Location.StartLine == expectedLine &&
                    d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
            )
        }
        // Healthy lines must have ZERO errors (0-based lines 11, 13, 19).
        for healthyLine in[]int32{11, 13, 19} {
            Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Location.StartLine == healthyLine)
        }
    }

    @Fact
    func Round6Regression_MissingBaseHierarchyBeatsCompetingExtensionPropertiesAndIndexers() {
        let (depPath, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let extIndexerPath = CompileCSharp15Fixture(scratchDir, "DerivedExtIndexer6425", `using DirectRef;
namespace DirectRef {
    public static class DerivedExtIndexer {
        extension(DerivedOptions o) {
            public int this[int i] { get => i; set { } }
        }
    }
}`, []string{depPath, refPath})
        let source = `package Probe

import DirectRef

public shared class P {
    public func InstPropRead(o DerivedOptions) int32 -> o.BaseProp
    public func InstPropWrite(o DerivedOptions) {
        o.BaseProp = 1
    }
    public func InstPropCompound(o DerivedOptions) {
        o.BaseProp += 1
    }
    public func StaticPropRead() int32 -> DerivedOptions.StaticBaseProp
    public func StaticPropWrite() {
        DerivedOptions.StaticBaseProp = 1
    }
    public func StaticPropCompound() {
        DerivedOptions.StaticBaseProp += 1
    }
    public func InstIndexerRead(o DerivedOptions) int32 -> o[0]
    public func InstIndexerWrite(o DerivedOptions) {
        o[0] = 1
    }
    public func OwnPropAndMidIndexerStillWork(o DerivedOptions, mid MidDerivedOptions) int32 -> o.OwnProp + mid[0]
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{refPath, extIndexerPath})
        let compilation = GSharpCompilation(resolver, GSharpSyntaxTree.Parse(SourceText.From(source, "Round6.gs"))){
            IsLibrary = true
        }
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        // 0-based lines that MUST report GS0647 for missing BaseOptions instead of binding competing extensions:
        for expectedLine in[]int32{5, 7, 10, 12, 14, 17, 19, 21} {
            Assert.Contains(
                errors,
                (d GSharpDiagnostic) -> d.Id == "GS0647" &&
                    d.Location.StartLine == expectedLine &&
                    d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
            )
        }
        // Healthy resolved OwnProp and MidDerivedOptions[0] remain unaffected (0-based line 23).
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Location.StartLine == 23)
    }

    @Fact
    func Round7Regressions_AllNineReviewFindings() {
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `package Probe

import System
import DirectRef

public func (h SrcExtHost) Read() int32 -> 1

public class SubNonFriend : InternalMidHost {
    public func ReadInherited() int32 -> this.P + this.F
}

public shared class P {
    public func NonGenericArgHierarchy(d DerivedOptions) int32 -> ArgConvHost.Pick(d)
    public func ExactArityMethodGroup() Func[int32] -> MethodGroupOptHost.M
    public func CallUsesOptionalOverload() object -> MethodGroupOptHost.M()
    public func StaticMethodBeatsStaticExt() object -> StaticExtMethodHost.M()
    public func DelegateFieldBeatsExt(h DelegateMemberHost) {
        h.RunField()
    }
    public func DelegatePropBeatsExt(h DelegateMemberHost) {
        h.RunProp()
    }
    public func MethodGroupPreservesArgHierarchy(h Holder) Func[DerivedOptions, int32] -> h.TakeClassExt
    public func MethodGroupPreservesNonGenericArgHierarchy() Func[DerivedOptions, int32] -> ArgConvHost.Pick
    public func SourceExtGroupBlockedNaturally(h SrcExtHost) object {
        let f = h.Read
        return f
    }
    public func SourceExtGroupBlockedTargeted(h SrcExtHost) Func[int32] -> h.Read
    public func CrossKindEventShadowField(d EventFieldShadowDerived) {
        d.E += () -> { }
    }
    public func CrossKindEventShadowProp(d EventPropShadowDerived) {
        d.E += () -> { }
    }
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{refPath})
        let compilation = GSharpCompilation(resolver, GSharpSyntaxTree.Parse(SourceText.From(source, "Round7.gs"))){
            IsLibrary = true
        }
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        // Healthy lines MUST have ZERO errors:
        // 8: SubNonFriend.ReadInherited() (non-friend internal Mid.P/Mid.F do not hide public Root.P/Root.F)
        // 13: MethodGroupOptHost.M -> Func[int32] (exact arity excludes M(int x = 0))
        for healthyLine in[]int32{8, 13} {
            Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Location.StartLine == healthyLine)
        }
        // Broken lines MUST report GS0647:
        // 12: ArgConvHost.Pick(d) (non-generic argument conversion with missing base implementing IDisposable)
        // 14: MethodGroupOptHost.M() (call uses optional parameter expansion)
        // 15: StaticExtMethodHost.M() (ordinary static method beats static extension)
        // 17: h.RunField() (delegate field beats extension)
        // 20: h.RunProp() (delegate property beats extension)
        // 22: Holder.TakeClassArg -> Func[DerivedOptions, int32] (method-group retains MissingArgumentHierarchyType)
        // 24: let f = h.Read (naturally typed single-candidate source extension group)
        // 27: h.Read -> Func[int32] (targeted source extension group)
        // 29: d.E += () -> { } (field shadows Base.E event)
        // 32: d.E += () -> { } (property shadows Base.E event)
        let dump = string.Join(
            Environment.NewLine,
            errors.Select((d GSharpDiagnostic) -> d.Id + " L" + d.Location.StartLine.ToString() + ": " + d.Message)
        )
        for expectedLine in[]int32{12, 14, 15, 17, 20, 22, 23, 25, 28, 30, 33} {
            Assert.True(
                errors.Any(
                    (d GSharpDiagnostic) -> d.Id == "GS0647" &&
                        d.Location.StartLine == expectedLine &&
                        d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
                ),
                "Missing GS0647 on line " + expectedLine.ToString() + ":\n" + dump
            )
        }
    }

    @Fact
    func Round8Regressions_AllThreeReviewFindings() {
        let (depPath, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let extIndexerPath = CompileCSharp15Fixture(scratchDir, "ExtIndexerRound8", `namespace DirectRef {
    public static class IdxArgExt {
        extension(IdxArgHost h) {
            public int this[object o] { get => 9; set { } }
            public int this[object o, int k] { get => 9; set { } }
        }
    }
}`, []string{refPath})
        // Emit a real G# library declaring a suspending method whose metadata carries
        // [Gsharp.Concurrency.Suspending] and the hidden trailing Gsharp.Concurrency.Context `<>ctx`.
        let suspendLibPath = Path.Combine(scratchDir, "SuspendLib6425.dll")
        let channelsPath = typeof(Gsharp.Concurrency.Context).Assembly.Location
        let suspendSource = `package DirectRef

import MissingDep

public class SuspendHost {
    public suspend func Read() SyntaxToken -> default(SyntaxToken)
}
`
        using let suspendResolver = ReferenceResolver.WithReferences([]string{depPath, channelsPath})
        let suspendComp = GSharpCompilation(
            suspendResolver,
            GSharpSyntaxTree.Parse(SourceText.From(suspendSource, "SuspendLib.gs"))
        ){IsLibrary = true}
        using let suspendStream = File.Create(suspendLibPath)
        let emitResult = suspendComp.Emit(suspendStream)
        suspendStream.Dispose()
        Assert.True(
            emitResult.Success,
            string.Join(Environment.NewLine, emitResult.Diagnostics.Select((d GSharpDiagnostic) -> d.ToString()))
        )

        let source = `package Probe

import System
import DirectRef

public func (h SuspendHost) Read() int32 -> 1

public class CrossKindSub : CrossKindMid {
    public func ReadProp() int32 -> this.P
    public func WriteProp() {
        this.P = 1
    }
    public func ReadField() int32 -> this.F
    public func WriteField() {
        this.F = 1
    }
}

public shared class P {
    public func IdxRead(h IdxArgHost, d DerivedOptions) int32 -> h[d]
    public func IdxWrite(h IdxArgHost, d DerivedOptions) {
        h[d] = 1
    }
    public func MultiIdxRead(h IdxArgHost, d DerivedOptions) int32 -> h[d, 0]
    public func MultiIdxWrite(h IdxArgHost, d DerivedOptions) {
        h[d, 0] = 1
    }
    public func SuspendGroupTargeted(h SuspendHost) Func[int32] -> h.Read
    public func SuspendGroupNatural(h SuspendHost) object {
        let f = h.Read
        return f
    }
}
`
        using let resolver = ReferenceResolver.WithReferences(
            []string{refPath, extIndexerPath, suspendLibPath, channelsPath}
        )
        let compilation = GSharpCompilation(resolver, GSharpSyntaxTree.Parse(SourceText.From(source, "Round8.gs"))){
            IsLibrary = true
        }
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        let dump = string.Join(
            Environment.NewLine,
            errors.Select((d GSharpDiagnostic) -> d.Id + " L" + d.Location.StartLine.ToString() + ": " + d.Message)
        )
        // Broken lines MUST report GS0647:
        // 8: this.P read (missing field shadows healthy Root.P property)
        // 10: this.P = 1 write (missing field shadows healthy Root.P property)
        // 12: this.F read (missing property shadows healthy Root.F field)
        // 14: this.F = 1 write (missing property shadows healthy Root.F field)
        // 19: h[d] read (missing index-arg hierarchy before extension indexer)
        // 21: h[d] = 1 write (missing index-arg hierarchy before extension indexer)
        // 23: h[d, 0] multi-index read
        // 25: h[d, 0] = 1 multi-index write
        // 27: h.Read -> Func[int32] (suspending 0-logical-arg method beats source extension)
        // 29: let f = h.Read (naturally typed single-candidate source extension blocked)
        for expectedLine in[]int32{8, 10, 12, 14, 19, 21, 23, 25, 27, 29} {
            Assert.True(
                errors.Any(
                    (d GSharpDiagnostic) -> d.Id == "GS0647" &&
                        d.Location.StartLine == expectedLine &&
                        d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
                ),
                "Missing GS0647 on line " + expectedLine.ToString() + ":\n" + dump
            )
        }
    }

    @Fact
    func Round9Regressions_AllThreeReviewFindings() {
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let extIndexerPath = CompileCSharp15Fixture(scratchDir, "ExtMultiIndexerRound9", `namespace DirectRef {
    public static class MultiExtShadowExt {
        extension(MultiExtShadowHost h) {
            public int this[int a, int b] { get => 9; set { } }
        }
    }
}`, []string{refPath})
        let source = `package Probe

import DirectRef

public func (x IConstrainedHost) Work(n int32) int32 -> 1

public shared class P {
    public func AnnotatedRead() int32 -> AnnotatedIndexerApi.Get()[0]
    public func AnnotatedWrite() {
        AnnotatedIndexerApi.Get()[0] = 1
    }
    public func MultiShadowWrite(d MultiShadowDerived) {
        d[0, 0] = 1
    }
    public func MultiShadowCompound(d MultiShadowDerived) {
        d[0, 0] += 1
    }
    public func MultiExtBlockedWrite(h MultiExtShadowHost) {
        h[0, 0] = 1
    }
    public func ConstrainedCall[T IConstrainedHost](x T) int32 -> x.Work(1)
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{refPath, extIndexerPath})
        let compilation = GSharpCompilation(resolver, GSharpSyntaxTree.Parse(SourceText.From(source, "Round9.gs"))){
            IsLibrary = true
        }
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        let dump = string.Join(
            Environment.NewLine,
            errors.Select((d GSharpDiagnostic) -> d.Id + " L" + d.Location.StartLine.ToString() + ": " + d.Message)
        )
        // Broken lines MUST report GS0647:
        // 7: AnnotatedIndexerApi.Get()[0] read on NullabilityAnnotatedTypeSymbol receiver
        // 9: AnnotatedIndexerApi.Get()[0] = 1 write on NullabilityAnnotatedTypeSymbol receiver
        // 12: d[0, 0] = 1 shadowed multi-index assignment
        // 15: d[0, 0] += 1 shadowed multi-index compound assignment
        // 18: h[0, 0] = 1 unavailable multi-index setter blocking competing extension indexer
        // 20: x.Work(1) constrained type-parameter call with missing generic constraint
        for expectedLine in[]int32{7, 9, 12, 15, 18, 20} {
            Assert.True(
                errors.Any(
                    (d GSharpDiagnostic) -> d.Id == "GS0647" &&
                        d.Location.StartLine == expectedLine &&
                        d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
                ),
                "Missing GS0647 on line " + expectedLine.ToString() + ":\n" + dump
            )
        }
    }

    @Fact
    func Round10Regressions_AllFourReviewFindings() {
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `package Probe

import System.Collections.Generic
import DirectRef

public shared class P {
    public func OneArgCtor(x IDerivedDisposableArg) CtorArgHost -> CtorArgHost(x)
    public func MultiArgCtor(x IDerivedDisposableArg) CtorArgHost -> CtorArgHost(x, 1)
    public func StaticGenericExt() int32 -> StaticGenBox[int32].M(1)
    public func CovariantSeq(seq IEnumerable[DerivedOptions]) int32 -> CovariantHost.PickSeq(seq)
    public func CovariantArr(arr []DerivedOptions) int32 -> CovariantHost.PickSeq(arr)
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{refPath})
        let compilation = GSharpCompilation(resolver, GSharpSyntaxTree.Parse(SourceText.From(source, "Round10.gs"))){
            IsLibrary = true
        }
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        let dump = string.Join(
            Environment.NewLine,
            errors.Select((d GSharpDiagnostic) -> d.Id + " L" + d.Location.StartLine.ToString() + ": " + d.Message)
        )
        // Broken lines MUST report GS0647:
        // 6: CtorArgHost(x) 1-arg ctor does not fall through to checked cast
        // 7: CtorArgHost(x, 1) multi-arg ctor reports GS0647 instead of ordinary overload error
        // 8: StaticGenBox[int32].M(1) generic static extension constraint failure beats M(object)
        // 9: CovariantHost.PickSeq(seq) recurses into IEnumerable[DerivedOptions] generic arg
        // 10: CovariantHost.PickSeq(arr) recurses into []DerivedOptions element type
        for expectedLine in[]int32{6, 7, 8, 9, 10} {
            Assert.True(
                errors.Any(
                    (d GSharpDiagnostic) -> d.Id == "GS0647" &&
                        d.Location.StartLine == expectedLine &&
                        d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
                ),
                "Missing GS0647 on line " + expectedLine.ToString() + ":\n" + dump
            )
        }
        // Finding #2: unprojectable inferred type arg on Echo<T>(T) must NOT silently fall back to Echo(object).
        Assert.True(resolver.TryResolveType("DirectRef.EchoHost", out var echoHostType))
        let echoMethods = echoHostType
            .GetMethods()
            .Where((m System.Reflection.MethodInfo) -> m.Name == "Echo")
            .ToArray()
        let echoResolution = GSharp
            .Core
            .CodeAnalysis
            .Binding
            .OverloadResolution
            .ClrOverloadResolution
            .Resolve(
                echoMethods,
                []Type? {typeof(string)},
                projectTypeArgument: (t Type) -> {
                    let ex = InvalidOperationException("Missing")
                    ex.Data["GSharp.UnprojectableTypeName"] = "MissingDep.SyntaxToken"
                    ex.Data[
                        "GSharp.UnprojectableAssemblyName"
                    ] = "MissingDep6425, Version=2.3.4.0, Culture=neutral, PublicKeyToken=null"
                    throw ex
                }
            )
        Assert.Equal(
            GSharp.Core.CodeAnalysis.Binding.OverloadResolution.ClrOverloadResolution.ResolutionOutcome.NoneApplicable,
            echoResolution.Outcome
        )
        Assert.True(
            echoResolution.MissingAssemblyReference is {} missingEchoRef &&
                missingEchoRef.AssemblyName.Contains("MissingDep6425", StringComparison.Ordinal)
        )
    }

    @Fact
    func Round11Regressions_AllFiveReviewFindings() {
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `package Probe

import DirectRef

public class InheritedGenericSub : InheritedGenericBase {
    public func TriggerInherited() int32 -> this.CallMissing(1)
}

public shared class P {
    public func HealthyArityStaticExt() int32 -> StaticArityBox[int32].M[string]()
    public func MatchingArityStaticExt() int32 -> StaticArityBox[int32].M[string](1)
    public func SingleBlockStaticExtMissing(d DerivedOptions) int32 -> SingleBlockStaticHost.Pick(d)
    public func CrossBlockStaticExtMissing(d DerivedOptions) int32 -> CrossBlockDerived.Pick(d)
    public func HealthyBaseItemNotBlockedByIndexer(d ItemIndexerDerived) int32 -> d.Item
    public func InferenceFailureMissingHierarchy(s DerivedSeqOptions) int32 -> SeqInferHost.Pick(s)
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{refPath})
        let compilation = GSharpCompilation(resolver, GSharpSyntaxTree.Parse(SourceText.From(source, "Round11.gs"))){
            IsLibrary = true
        }
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        let dump = string.Join(
            Environment.NewLine,
            errors.Select((d GSharpDiagnostic) -> d.Id + " L" + d.Location.StartLine.ToString() + ": " + d.Message)
        )
        // Healthy lines MUST have ZERO errors:
        // 9: StaticArityBox[int32].M[string]() (wrong-arity M<U>(int) must not trigger GS0647)
        // 13: d.Item (unavailable Derived.this[int] indexer must not block Base.Item property)
        for healthyLine in[]int32{9, 13} {
            Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Location.StartLine == healthyLine)
        }
        // Broken lines MUST report GS0647:
        // 5: this.CallMissing(1) on source subclass of InheritedGenericBase
        // 10: StaticArityBox[int32].M[string](1) (matching-arity M<U>(int) where U : IBaseContract)
        // 11: SingleBlockStaticHost.Pick(d) (single-block static extension preserves missing arg hierarchy)
        // 12: CrossBlockDerived.Pick(d) (cross-block static extension preserves missing arg hierarchy)
        // 14: SeqInferHost.Pick(s) (inference failure on MissingBase : IEnumerable<int> beats Pick(object))
        for expectedLine in[]int32{5, 10, 11, 12, 14} {
            Assert.True(
                errors.Any(
                    (d GSharpDiagnostic) -> d.Id == "GS0647" &&
                        d.Location.StartLine == expectedLine &&
                        d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
                ),
                "Missing GS0647 on line " + expectedLine.ToString() + ":\n" + dump
            )
        }
    }

    @Fact
    func Round12Regressions_InheritedShadowsAndDataMemberCallBarriers() {
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `package Probe

import DirectRef

public class SubPublic : SubShadowMidPublic {
    public func ViaThis() object -> this.M()
    public func Unqualified() object -> M()
}

public class SubProtected : SubShadowMidProtected {
    public func ViaThis() object -> this.M()
    public func Unqualified() object -> M()
}

public class SubPrivate : SubShadowMidPrivate {
    public func ViaThis() int32 -> this.M()
    public func Unqualified() int32 -> M()
}

public shared class P {
    public func FieldShadow(d RunDerivedField) {
        d.Run()
    }
    public func PropShadow(d RunDerivedProp) {
        d.Run()
    }
    public func StaticFieldShadow() {
        RunStaticDerivedField.Run()
    }
    public func HealthyBaseRun(b RunBase) int32 -> b.Run()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{refPath})
        let compilation = GSharpCompilation(resolver, GSharpSyntaxTree.Parse(SourceText.From(source, "Round12.gs"))){
            IsLibrary = true
        }
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        let dump = string.Join(
            Environment.NewLine,
            errors.Select((d GSharpDiagnostic) -> d.Id + " L" + d.Location.StartLine.ToString() + ": " + d.Message)
        )
        // Healthy lines MUST have ZERO errors:
        // 15, 16: SubPrivate calling this.M() / M() (private Mid.M does not block Root.M)
        // 29: b.Run() on RunBase (healthy base method)
        for healthyLine in[]int32{15, 16, 29} {
            Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Location.StartLine == healthyLine)
        }
        // Broken lines MUST report GS0647:
        // 5, 6: SubPublic calling this.M() / M() (public Mid.M blocks Root.M)
        // 10, 11: SubProtected calling this.M() / M() (protected Mid.M blocks Root.M)
        // 21: d.Run() on RunDerivedField (field shadows Base.Run())
        // 24: d.Run() on RunDerivedProp (property shadows Base.Run())
        // 27: RunStaticDerivedField.Run() (static field shadows static Base.Run())
        for expectedLine in[]int32{5, 6, 10, 11, 21, 24, 27} {
            Assert.True(
                errors.Any(
                    (d GSharpDiagnostic) -> d.Id == "GS0647" &&
                        d.Location.StartLine == expectedLine &&
                        d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
                ),
                "Missing GS0647 on line " + expectedLine.ToString() + ":\n" + dump
            )
        }
    }

    @Fact
    func Round13Regressions_EmptyInheritedCandidatesAndConcreteGenericWrapper() {
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `package Probe

import DirectRef

public class SubEmptyHost : EmptyCandidateHost {
    public func ViaThis() object -> this.Read()
    public func ViaBase() object -> base.Read()
    public func Unqualified() object -> Read()
}

public class SubEmptySourceOverride : EmptyCandidateHost {
    public func Read() int32 -> 42
    public func CallOwn() int32 -> this.Read()
}

public shared class P {
    public func ViaSubReceiver(s SubEmptyHost) object -> s.Read()
    public func ConcreteWrapperCovariance(bag DerivedOptionsBag) int32 -> CovariantHost.PickSeq(bag)
    public func HealthyCrtpGuard(selfBag SelfBag, n int32) int32 -> CovariantHost.PickSeq(selfBag) + CovariantHost.PickSeq(n)
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{refPath})
        let compilation = GSharpCompilation(resolver, GSharpSyntaxTree.Parse(SourceText.From(source, "Round13.gs"))){
            IsLibrary = true
        }
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        let dump = string.Join(
            Environment.NewLine,
            errors.Select((d GSharpDiagnostic) -> d.Id + " L" + d.Location.StartLine.ToString() + ": " + d.Message)
        )
        // Healthy lines MUST have ZERO errors:
        // 12: SubEmptySourceOverride.CallOwn() (source override on Sub wins cleanly)
        // 18: HealthyCrtpGuard (SelfBag : List<SelfBag> and int32 : IComparable<int32> terminate cleanly without GS0647)
        for healthyLine in[]int32{12, 18} {
            Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Location.StartLine == healthyLine)
        }
        // Broken lines MUST report GS0647:
        // 5, 6, 7: SubEmptyHost calling this.Read() / base.Read() / Read() (must not invoke Read(this EmptyCandidateHost))
        // 16: s.Read() on SubEmptyHost receiver (must not invoke Read(this EmptyCandidateHost))
        // 17: CovariantHost.PickSeq(bag) on Bag : List<DerivedOptions> (must not pick PickSeq(object))
        for expectedLine in[]int32{5, 6, 7, 16, 17} {
            Assert.True(
                errors.Any(
                    (d GSharpDiagnostic) -> d.Id == "GS0647" &&
                        d.Location.StartLine == expectedLine &&
                        d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
                ),
                "Missing GS0647 on line " + expectedLine.ToString() + ":\n" + dump
            )
        }
    }

    @Fact
    func Round14Regressions_AllThreeReviewFindings() {
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let source = `package Probe

import DirectRef

public interface Both : IHealthyMulti, IBrokenMulti { }

public shared class P {
    public func MultiInterfaceShadow(b Both) int32 -> b.M("x")
    public func StaticExtBlockShadow() int32 -> ExtBlockHost.M("x")
    public func InstanceExtBlockShadow(h ExtBlockHost) int32 -> h.M("x")
    public func HealthyUnrelatedExtBlock(u UnrelatedExtBlockHost) int32 -> u.M("x")
    public func DerivedInstanceBlocksBaseStatic() int32 -> StaticHiddenByInstanceDerived.M()
    public func GrandDerivedInstanceBlocksBaseStatic() int32 -> StaticHiddenByInstanceGrandDerived.M()
    public func PrivateInstanceDoesNotBlockBaseStatic() int32 -> StaticNotHiddenByPrivateInstanceDerived.M()
}
`
        using let resolver = ReferenceResolver.WithReferences([]string{refPath})
        let compilation = GSharpCompilation(resolver, GSharpSyntaxTree.Parse(SourceText.From(source, "Round14.gs"))){
            IsLibrary = true
        }
        let errors = compilation.GetDiagnostics().Where((d GSharpDiagnostic) -> d.IsError).ToArray()
        Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Id == "GS9997" || d.Id == "GS9998")
        let dump = string.Join(
            Environment.NewLine,
            errors.Select((d GSharpDiagnostic) -> d.Id + " L" + d.Location.StartLine.ToString() + ": " + d.Message)
        )
        // Healthy lines MUST have ZERO errors:
        // 10: u.M("x") on UnrelatedExtBlockHost (unrelated receiver block must not trigger GS0647)
        // 13: StaticNotHiddenByPrivateInstanceDerived.M() (private instance M does not block Base.static M)
        for healthyLine in[]int32{10, 13} {
            Assert.DoesNotContain(errors, (d GSharpDiagnostic) -> d.Location.StartLine == healthyLine)
        }
        // Broken lines MUST report GS0647:
        // 7: b.M("x") on Both : IHealthyMulti, IBrokenMulti (nonempty candidates; IBrokenMulti.M(string) beats IHealthyMulti.M(object))
        // 8: ExtBlockHost.M("x") static extension block (MissingToken M(string) beats int M(object))
        // 9: h.M("x") instance extension block (MissingToken M(string) beats int M(object))
        // 11: StaticHiddenByInstanceDerived.M() (public instance M(): MissingToken hides Base.static M())
        // 12: StaticHiddenByInstanceGrandDerived.M() (inherited public instance M(): MissingToken hides Base.static M())
        for expectedLine in[]int32{7, 8, 9, 11, 12} {
            Assert.True(
                errors.Any(
                    (d GSharpDiagnostic) -> d.Id == "GS0647" &&
                        d.Location.StartLine == expectedLine &&
                        d.Message.Contains("MissingDep6425", StringComparison.Ordinal)
                ),
                "Missing GS0647 on line " + expectedLine.ToString() + ":\n" + dump
            )
        }
    }

    private func BclMetadataReferences() []MetadataReference -> ReferenceResolver
        .HostTrustedPlatformAssemblyPaths()
        .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
        .ToArray()

    private func EmitCSharp(assemblyName string, source string, references IEnumerable[MetadataReference]) string {
        let outputPath = Path.Combine(scratchDir, assemblyName + ".dll")
        let parseOptions = CSharpParseOptions.Default.WithLanguageVersion(LanguageVersion.Preview)
        let comp = CSharpCompilation.Create(
            assemblyName,
            []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(source, parseOptions)},
            references,
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        using let stream = File.Create(outputPath)
        let emitted = comp.Emit(stream)
        Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
        return outputPath
    }

    private func BuildTwoAssemblyFixture(directory string)(DepPath string, RefPath string) {
        let bclReferences = BclMetadataReferences()
        let depPath = EmitCSharp("MissingDep6425", `[assembly: System.Reflection.AssemblyVersion("2.3.4.0")]
namespace MissingDep {
    public abstract class BaseOptions : System.IDisposable {
        public int BaseProp => 42;
        public int BaseMethod() => 7;
        public void Dispose() { }
    }
    public interface IBaseContract {
        int ContractMethod();
    }
    public interface IBaseDisposableContract : System.IDisposable { }
    public abstract class BaseSeqOptions : System.Collections.Generic.IEnumerable<int> {
        public System.Collections.Generic.IEnumerator<int> GetEnumerator() => null;
        System.Collections.IEnumerator System.Collections.IEnumerable.GetEnumerator() => null;
    }
    public struct SyntaxToken {
        public int RawKind;
    }
    public delegate void MissingHandler();
}`, bclReferences)
        let refPath = EmitCSharp("DirectRef6425", `using MissingDep;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
[assembly: System.Runtime.CompilerServices.InternalsVisibleTo("FriendConsumer6425")]
namespace DirectRef {
    public sealed class DerivedOptions : BaseOptions {
        public static DerivedOptions Default => new DerivedOptions();
        public int OwnProp => 10;
        public int OwnMethod() => 20;
        public static SyntaxToken StaticMakeToken() => default;
    }
    public class OpenDerivedOptions : BaseOptions { }
    public class LeafDerivedOptions : OpenDerivedOptions { }
    public class OpenSeqOptions : BaseSeqOptions { }
    public class LeafSeqOptions : OpenSeqOptions { }
    public interface IDerivedContract : IBaseContract { }
    public class MidDerivedOptions : BaseOptions {
        public int Shadowed() => 1;
        public int Shadowed(int x) => x;
        public int this[int i] => i;
    }
    public sealed class ShadowingMissingLeaf : MidDerivedOptions {
        public new SyntaxToken Shadowed() => default;
    }
    public sealed class ParamShadowLeaf : MidDerivedOptions {
        public new SyntaxToken this[int i] { get => default; set { } }
    }
    public sealed class InstanceVsExtHost {
        public SyntaxToken Read() => default;
    }
    public sealed class PrivateAndArityHost {
        private SyntaxToken Secret => default;
        public SyntaxToken TakeOne(int x) => default;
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
    }
    public sealed class PropFieldLeaf : PropFieldBase {
        public new SyntaxToken P { get; set; }
        public new SyntaxToken F;
        private new SyntaxToken PrivHidden => default;
    }
    public sealed class OptionalMissingCtor {
        public OptionalMissingCtor(int x, SyntaxToken token = default) { }
    }
    public struct StructWithMissingCtor {
        public StructWithMissingCtor(SyntaxToken token) { }
    }
    public struct StructWithMissingPairCtor {
        public StructWithMissingPairCtor(SyntaxToken token, int count) { }
    }
    public sealed class GenericWithMissingConstraint<T> where T : IBaseContract { }
    public sealed class Holder {
        public static int ConstrainedStatic<T>() where T : IBaseContract => 1;
        public int ConstrainedInstance<T>() where T : IBaseContract => 2;
        public static int TakeClass<T>() where T : class => 3;
        public static int TakeClassArg<T>(T value) where T : class => 4;
    }
    public static class HolderExtensions {
        public static SyntaxToken ReadMissing(this Holder h) => default;
        public static int HealthyExt(this Holder h) => 9;
        public static int Healthy(this int x) => x + 1;
        public static SyntaxToken Healthy(this string s) => default;
        public static int Read(this InstanceVsExtHost h) => 1;
        public static int Read(this InstanceVsExtHost h, int x) => x;
        public static int ConstrainedExt<T>(this Holder h) where T : IBaseContract => 4;
    }
    public class StaticOverloadBase {
        public static int M(int x) => x;
    }
    public sealed class StaticOverloadDerived : StaticOverloadBase {
        public static SyntaxToken M() => default;
    }
    public class CtorBase {
        public CtorBase() { }
        public CtorBase(int x, SyntaxToken token) { }
    }
    public sealed class CtorDerived : CtorBase {
        public CtorDerived() { }
    }
    public sealed class ObjectOptionalMissingCtor {
        public ObjectOptionalMissingCtor(object value, SyntaxToken token = default) { }
    }
    public sealed class StaticExtHost {
        public static SyntaxToken P { get; set; }
    }
    public sealed class GenericStaticExtHost<T> {
        public static SyntaxToken P { get; set; }
    }
    public static class StaticExtProperties {
        extension(StaticExtHost) {
            public static int P { get => 1; set { } }
        }
        extension<T>(GenericStaticExtHost<T>) {
            public static int P { get => 2; set { } }
        }
    }
    public sealed class GenericConstraintHost<T> {
        public int M<U>(U value) where U : IBaseContract => 1;
    }
    public static class GenericConstraintHostExtensions {
        public static int M(this GenericConstraintHost<int> h, int value) => 2;
    }
    public sealed class KeywordNamedHost {
        public SyntaxToken func() => default;
        public SyntaxToken let => default;
    }
    public static class KeywordExtensions {
        public static SyntaxToken var(this KeywordNamedHost h) => default;
    }
    public class ProtectedRoot {
        public static int M() => 1;
    }
    public class ProtectedMid : ProtectedRoot {
        protected static new SyntaxToken M() => default;
    }
    public static class ConstrainedGenericExtPair {
        public static int ConstrainedExtPair(this int n, int x) => n + x;
        public static int ConstrainedExtPair<T>(this string s, T x) where T : IBaseContract => s.Length;
    }
    public static class InferredArityHost {
        public static int Take(params int[] xs) => xs.Length;
        public static int Take<T>(T x, int required, params int[] xs) where T : IBaseContract => required;
        public static int Map(System.Func<int, int> f) => f(1);
        public static int Map<T>(System.Func<T, T> f, int required) where T : IBaseContract => required;
    }
    public class EventShadowBase {
        public event System.Action E;
    }
    public sealed class EventShadowDerived : EventShadowBase {
        public new event MissingHandler E;
    }
    public interface IMarker<T> { }
    public sealed class RecursiveNode<T> : IMarker<RecursiveNode<RecursiveNode<T>>> { }
    public class ProtectedInstRoot {
        public int M() => 1;
    }
    public class ProtectedInstMid : ProtectedInstRoot {
        protected new SyntaxToken M() => default;
    }
    public sealed class InstanceExtPropHost {
        public SyntaxToken P { get; set; }
    }
    public static class Round5Extensions {
        public static int ExtGroupPair(this Holder h, object o) => 1;
        public static SyntaxToken ExtGroupPair(this Holder h, string s) => default;
        public static int BaseMethod(this DerivedOptions o) => 99;
        extension(InstanceExtPropHost h) {
            public int P { get => 1; set { } }
        }
        extension(DerivedOptions o) {
            public int BaseProp { get => 1; set { } }
            public static int StaticBaseProp { get => 1; set { } }
        }
        extension(StaticExtMethodHost) {
            public static int M() => 1;
        }
        public static void RunField(this DelegateMemberHost h) { }
        public static void RunProp(this DelegateMemberHost h) { }
        public static int TakeClassExt<T>(this Holder h, T value) where T : class => 5;
    }
    public static class ArgConvHost {
        public static int Pick(System.IDisposable d) => 1;
        public static int Pick(object o) => 2;
    }
    public static class MethodGroupOptHost {
        public static int M() => 1;
        public static SyntaxToken M(int x = 0) => default;
    }
    public sealed class StaticExtMethodHost {
        public static SyntaxToken M() => default;
    }
    public sealed class DelegateMemberHost {
        public MissingHandler RunField;
        public MissingHandler RunProp => null;
    }
    public sealed class SrcExtHost {
        public SyntaxToken Read() => default;
    }
    public sealed class EventFieldShadowDerived : EventShadowBase {
        public new MissingHandler E;
    }
    public sealed class EventPropShadowDerived : EventShadowBase {
        public new MissingHandler E { get; set; }
    }
    public class InternalRootHost {
        public int P => 1;
        public int F = 2;
    }
    public class InternalMidHost : InternalRootHost {
        internal new SyntaxToken P => default;
        internal new SyntaxToken F;
    }
    public class CrossKindRoot {
        public int P { get => 1; set { } }
        public int F = 2;
    }
    public class CrossKindMid : CrossKindRoot {
        public new SyntaxToken P;
        public new SyntaxToken F { get; set; }
    }
    public sealed class IdxArgHost {
        public int this[System.IDisposable d] { get => 1; set { } }
        public int this[System.IDisposable d, int k] { get => 1; set { } }
    }
    public class AnnotShadowBase<T> {
        public int this[int i] { get => 1; set { } }
    }
    public sealed class AnnotShadowDerived<T> : AnnotShadowBase<T> {
        public new SyntaxToken this[int i] { get => default; set { } }
    }
    public static class AnnotatedIndexerApi {
#nullable enable
        public static AnnotShadowDerived<string?> Get() => new AnnotShadowDerived<string?>();
#nullable disable
    }
    public class MultiShadowBase {
        public int this[int a, int b] { get => 1; set { } }
    }
    public sealed class MultiShadowDerived : MultiShadowBase {
        public new SyntaxToken this[int a, int b] { get => default; set { } }
    }
    public sealed class MultiExtShadowHost {
        public SyntaxToken this[int a, int b] { get => default; set { } }
    }
    public interface IConstrainedHost {
        int Work<U>(U value) where U : IBaseContract;
    }
    public interface IDerivedDisposableArg : IBaseDisposableContract { }
    public class CtorArgHost {
        public CtorArgHost(System.IDisposable d) { }
        public CtorArgHost(object o) { }
        public CtorArgHost(System.IDisposable d, int n) { }
        public CtorArgHost(object o, int n) { }
    }
    public sealed class StaticGenBox<T> { }
    public static class StaticGenBoxExt {
        extension<T>(StaticGenBox<T>) {
            public static int M<U>(U value) where U : IBaseContract => 1;
            public static int M(object value) => 2;
        }
    }
    public static class CovariantHost {
        public static int PickSeq(System.Collections.Generic.IEnumerable<System.IDisposable> xs) => 1;
        public static int PickSeq(object o) => 2;
    }
    public static class ResultHost {
        public static int Pick(System.Func<System.IDisposable> f) => 1;
        public static int Pick(object o) => 2;
        public static int Only(System.Func<System.IDisposable> f) => 1;
        public static int PickSeq(System.Func<System.Collections.Generic.IEnumerable<System.IDisposable>> f) => 1;
        public static int PickSeq(object o) => 2;
        public static int OnlyObjects(System.Func<System.Collections.Generic.IEnumerable<object>> f) => 1;
        public static int PickComparer(System.Func<System.Collections.Generic.IComparer<object>> f) => 1;
        public static int PickComparer(object o) => 2;
        public static int PickConsumer(System.Func<System.Action<object>> f) => 1;
        public static int PickConsumer(object o) => 2;
        public static int PickGroup(System.Func<System.Linq.IGrouping<string, object>> f) => 1;
        public static int PickGroup(object o) => 2;
        public static int PickGroups(System.Func<System.Collections.Generic.IEnumerable<System.Linq.IGrouping<System.IDisposable, object>>> f) => 1;
        public static int PickGroups(object o) => 2;
        public static int PickArray(System.Func<System.IDisposable[]> f) => 1;
        public static int PickArray(object o) => 2;
        public static int PickList(System.Func<System.Collections.Generic.IList<System.IDisposable>> f) => 1;
        public static int PickList(object o) => 2;
        public static int OnlyOpenSeq(System.Func<System.Collections.Generic.IEnumerable<OpenDerivedOptions>> f) => 1;
        public static int OnlyOpenSeqs(params System.Func<System.Collections.Generic.IEnumerable<OpenDerivedOptions>>[] fs) => 1;
        public static int OnlyLeafComparer(System.Func<System.Collections.Generic.IComparer<LeafDerivedOptions>> f) => 1;
        public static int OnlyLeafConsumer(System.Func<System.Action<LeafDerivedOptions>> f) => 1;
        public static int PickOpenSeq(System.Func<System.Collections.Generic.IEnumerable<OpenDerivedOptions>> f) => 1;
        public static int OnlyOpen(System.Func<OpenDerivedOptions> f) => 1;
        public static int OnlyOpenOrObjects(System.Func<System.Collections.Generic.IEnumerable<OpenDerivedOptions>> f) => 1;
        public static string OnlyOpenOrObjects(System.Func<System.Collections.Generic.IEnumerable<object>> f) => null;
        public static int OnlyLeafInput(System.Func<LeafDerivedOptions, OpenDerivedOptions> f) => 1;
        public static int PickOpenSeq(object o) => 2;
        public static int PickInput(System.Func<LeafDerivedOptions, System.IDisposable> f) => 1;
        public static int PickInput(object o) => 2;
        public static int OnlyInput(System.Func<LeafDerivedOptions, System.IDisposable> f) => 1;
        public static int PickLeaf(System.Func<LeafDerivedOptions> f) => 1;
        public static int PickLeaf(object o) => 2;
        public static int OnlyLeaf(System.Func<LeafDerivedOptions> f) => 1;
        public static int OnlyLeaves(params System.Func<LeafDerivedOptions>[] fs) => 1;
        public static int PickAny(params System.Func<System.IDisposable>[] fs) => 1;
        public static int PickAny(params object[] os) => 2;
        public static int PickSeqs(params System.Collections.Generic.IEnumerable<System.IDisposable>[] xs) => 1;
        public static int PickSeqs(params object[] os) => 2;
        public static int PickAll<T>(params System.Collections.Generic.IEnumerable<T>[] xs) => 1;
        public static int PickAll(params object[] os) => 2;
        public static int OnlyAll<T>(params System.Collections.Generic.IEnumerable<T>[] xs) => 1;
        public static int PickAllOpen<T>(params System.Collections.Generic.IEnumerable<T>[] xs) => 1;
        public static int PickAllOpen(params OpenSeqOptions[] os) => 2;
        public static int PickInt(System.Func<int> f) => 1;
        public static int PickInt(object o) => 2;
        public static int PickArity(System.Func<int, System.IDisposable> f) => 1;
        public static int PickArity(object o) => 2;
        public static int PickParameter(System.Func<string, System.IDisposable> f) => 1;
        public static int PickParameter(object o) => 2;
        public static int PickAction(System.Action a) => 1;
        public static int PickAction(object o) => 2;
        public delegate System.IDisposable Maker();
        public static int PickMaker(Maker m) => 1;
        public static int PickMaker(object o) => 2;
    }
    public static class ShapeHost {
        public static int PickFuncs(System.Collections.Generic.IEnumerable<System.Func<System.IDisposable>> f) => 1;
        public static int PickFuncs(object o) => 2;
        public static int PickLeafConsumer(System.Action<LeafDerivedOptions> f) => 1;
        public static int PickLeafConsumer(object o) => 2;
        public static int PickNestedFunc(System.Func<System.Func<System.IDisposable>> f) => 1;
        public static int PickNestedFunc(object o) => 2;
        public static int PickLeafCmp(System.Func<System.Collections.Generic.IComparer<LeafDerivedOptions>> f) => 1;
        public static int PickLeafCmp(object o) => 2;
        public static int PickLeafInput(System.Func<LeafDerivedOptions, System.IDisposable> f) => 1;
        public static int PickLeafInput(object o) => 2;
        public static int PickByIn(in System.Func<System.IDisposable> f) => 1;
        public static int PickByIn(object o) => 2;
        public static int PickLeaf(LeafDerivedOptions value) => 1;
        public static int PickLeaf(object o) => 2;
        public static int PickLeafFunc(System.Func<LeafDerivedOptions> f) => 1;
        public static int PickLeafFunc(object o) => 2;
        public static int PickLeafItems(System.Collections.Generic.IEnumerable<LeafDerivedOptions> items) => 1;
        public static int PickLeafItems(object o) => 2;
    }
    public sealed class IndexHost {
        public int this[System.Func<System.IDisposable> f] => 1;
        public int this[object o] => 2;
    }
    public static class BoundedHost {
        public static int Pick<T>(T value) where T : System.IDisposable => 1;
        public static int Pick(object value) => 2;
        public static int PickClass<T>(T value) where T : MidDerivedOptions => 1;
        public static int PickClass(object value) => 2;
        public static int PickAny(params System.IDisposable[] values) => 1;
        public static int PickAny(params object[] values) => 2;
        public static int PickNumbers<T>(T value) where T : System.Collections.Generic.IEnumerable<int> => 1;
        public static int PickNumbers(object value) => 2;
        public static int PickNever<T>(object value) => 1;
        public static int PickNever(object value) => 2;
        public static int PickNeverAny<T>(params object[] values) => 1;
        public static int PickNeverAny(params object[] values) => 2;
        public static int PickQueue<T>(System.Collections.Generic.Queue<T> value) => 1;
        public static int PickQueue(object value) => 2;
        public static int CountAll<T>(params T[] values) => values.Length;
        public static int PickUnused<T, TUnused>(T value) => 1;
        public static int PickUnused(object value) => 2;
        public static int PickDeep<T>(System.Collections.Generic.IEnumerable<System.Collections.Generic.IEnumerable<T>> value) => 1;
        public static int PickDeep(object value) => 2;
        public static int PickItem<T>(int tag, System.Collections.Generic.IEnumerable<T> items) => 1;
        public static int PickItem(int tag, object items) => 2;
        public static int PickWrapped(DisposableItems items) => 1;
        public static int PickWrapped(object items) => 2;
        public static int PickNested(
            System.Collections.Generic.IEnumerable<System.Collections.Generic.IEnumerable<System.IDisposable>> items) => 1;
        public static int PickNested(object items) => 2;
    }
    public sealed class DisposableItems {
        public static implicit operator DisposableItems(System.IDisposable[] items) => new DisposableItems();
    }
    public static class EchoHost {
        public static int Echo<T>(T value) => 1;
        public static int Echo(object value) => 2;
    }
    public sealed class StaticArityBox<T> { }
    public static class StaticArityBoxExt {
        extension<T>(StaticArityBox<T>) {
            public static int M<U>() => 1;
            public static int M<U>(int required) where U : IBaseContract => 2;
        }
    }
    public sealed class SingleBlockStaticHost { }
    public class CrossBlockBase { }
    public sealed class CrossBlockDerived : CrossBlockBase { }
    public static class StaticResolutionExt1 {
        extension(SingleBlockStaticHost) {
            public static int Pick(System.IDisposable d) => 1;
            public static int Pick(object o) => 2;
        }
    }
    public static class StaticResolutionExt2 {
        extension(CrossBlockBase) {
            public static int Pick(object o) => 2;
        }
    }
    public static class StaticResolutionExt3 {
        extension(CrossBlockDerived) {
            public static int Pick(System.IDisposable d) => 1;
        }
    }
    public class ItemPropBase {
        public int Item => 7;
    }
    public sealed class ItemIndexerDerived : ItemPropBase {
        public SyntaxToken this[int i] => default;
    }
    public class InheritedGenericBase {
        public int CallMissing<U>(U value) where U : IBaseContract => 1;
    }
    public sealed class DerivedSeqOptions : BaseSeqOptions { }
    public static class SeqInferHost {
        public static int Pick<T>(System.Collections.Generic.IEnumerable<T> xs) => 1;
        public static int Pick(object o) => 2;
    }
    public class SubShadowRoot {
        public int M() => 1;
    }
    public class SubShadowMidPublic : SubShadowRoot {
        public new SyntaxToken M() => default;
    }
    public class SubShadowMidProtected : SubShadowRoot {
        protected new SyntaxToken M() => default;
    }
    public class SubShadowMidPrivate : SubShadowRoot {
        private new SyntaxToken M() => default;
    }
    public class RunBase {
        public int Run() => 1;
    }
    public sealed class RunDerivedField : RunBase {
        public new MissingHandler Run;
    }
    public sealed class RunDerivedProp : RunBase {
        public new MissingHandler Run => null;
    }
    public class RunStaticBase {
        public static int Run() => 1;
    }
    public sealed class RunStaticDerivedField : RunStaticBase {
        public static new MissingHandler Run;
    }
    public class EmptyCandidateHost {
        public SyntaxToken Read() => default;
    }
    public static class EmptyCandidateHostExt {
        public static int Read(this EmptyCandidateHost h) => 1;
    }
    public sealed class DerivedOptionsBag : System.Collections.Generic.List<DerivedOptions> { }
    public sealed class SelfBag : System.Collections.Generic.List<SelfBag> { }
    public interface IHealthyMulti {
        int M(object o);
    }
    public interface IBrokenMulti {
        SyntaxToken M(string s);
    }
    public sealed class ExtBlockHost { }
    public sealed class UnrelatedExtBlockHost { }
    public static class ExtBlockShadow1 {
        extension(ExtBlockHost) {
            public static SyntaxToken M(string s) => default;
            public static int M(object o) => 1;
        }
    }
    public static class ExtBlockShadow2 {
        extension(ExtBlockHost h) {
            public SyntaxToken M(string s) => default;
            public int M(object o) => 1;
        }
    }
    public static class ExtBlockUnrelated {
        extension(UnrelatedExtBlockHost u) {
            public int M(string s) => 2;
        }
    }
    public class StaticHiddenByInstanceBase {
        public static int M() => 1;
    }
    public class StaticHiddenByInstanceDerived : StaticHiddenByInstanceBase {
        public new SyntaxToken M() => default;
    }
    public sealed class StaticHiddenByInstanceGrandDerived : StaticHiddenByInstanceDerived { }
    public sealed class StaticNotHiddenByPrivateInstanceDerived : StaticHiddenByInstanceBase {
        private new SyntaxToken M() => default;
    }
    public static class Standalone {
        public static int Add(int a, int b) => a + b;
    }
}`, bclReferences.Append(MetadataReference.CreateFromFile(depPath)))
        return (depPath, refPath)
    }

    private func CompileCSharp15Fixture(
        directory string,
        assemblyName string,
        source string,
        extraReferences []string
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

    /// Compiles [`declarations`](paramref) from line 4 on, without the assembly that holds the base classes of DirectRef.
    private func CompileLibraryWithMissingDependency(declarations string)(ExitCode int32, Output string) {
        let (_, refPath) = BuildTwoAssemblyFixture(scratchDir)
        let sourcePath = Path.Combine(scratchDir, "Library.gs")
        File.WriteAllText(
            sourcePath,
            "package Library\nimport DirectRef\nimport System.Collections.Generic\n" + declarations + "\n"
        )
        let (exitCode, stdout, stderr) = RunDriver(
            []string{sourcePath, "/target:library", "/r:" + refPath, "/out:" + Path.Combine(scratchDir, "Library.dll")}
        )
        return (exitCode, stdout + stderr)
    }

    private func RunDriver(args []string)(ExitCode int32, Stdout string, Stderr string) {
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
