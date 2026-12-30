// <copyright file="Issue5174ImportedClrSlotsAndConstraintsTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Compiler
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.Tests
import Microsoft.CodeAnalysis
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Emit
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Runtime.ExceptionServices
import System.Runtime.Loader
import Xunit
import GSharpCompilation = GSharp.Core.CodeAnalysis.Compilation.Compilation
import GSharpDiagnostic = GSharp.Core.CodeAnalysis.Diagnostic
import GSharpSyntaxTree = GSharp.Core.CodeAnalysis.Syntax.SyntaxTree

open class Issue5174ImportedClrSlotsAndConstraintsTests : IDisposable {
    private let scratchDir string

    init() {
        scratchDir = Path.Combine(AppContext.BaseDirectory, "gs5174-" + Guid.NewGuid().ToString("N"))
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
    func Issue5174_Driver_CovariantReturnAndGenericBaseOverrides_CompileVerifyAndRun() {
        using let fixture = CSharpFixture(SlotsFixtureSource, assemblyName: "Slots5174")
        let references = RuntimeReferences().Concat([]string{fixture.AssemblyPath}).ToArray()
        let source = `import Slots5174
import System.Collections.Generic

public class Complete : CovariantMid {
    public override func Pending() int32 -> 7
}

public class GenericComplete : GenericMid[int32] {
    public override func Pending() int32 -> 9
}

public class Runner {
    shared {
        public func Run() string {
            let complete = Complete()
            let root CovariantRoot = complete
            let mid CovariantMid = complete
            let gen = GenericComplete()
            let items = gen.Echo(List[int32]{41})
            return "${root.Build()}|${mid.Build()}|${complete.Pending()}|${items[0]}|${gen.Pending()}"
        }
    }
}
`
        let result = CompileSource(scratchDir, "CovariantConsumer.gs", source, references)
        Assert.True(result.ExitCode == 0, result.Output)
        Assert.True(File.Exists(result.AssemblyPath), result.Output)
        IlVerifier.Verify(result.AssemblyPath, references)
        let output = InvokeStaticString(result.AssemblyPath, "Default.Runner", "Run", []string{fixture.AssemblyPath})
        Assert.Equal("covariant|covariant|7|41|9", output)
    }

    @Fact
    func Issue5174_SameClrMethodSlot_MetadataLoadContext_ResolvesOverridesCovariantAndNewSlot() {
        using let fixture = CSharpFixture(SlotsFixtureSource, assemblyName: "Slots5174Slots")
        let paths = RuntimeReferences().Concat([]string{fixture.AssemblyPath}).ToArray()
        using let mlc = MetadataLoadContext(PathAssemblyResolver(paths), coreAssemblyName: "System.Private.CoreLib")
        let core = mlc.CoreAssembly!!
        let asm = mlc.LoadFromAssemblyPath(fixture.AssemblyPath)
        let objectToString = core.GetType("System.Object", true)!!.GetMethod("ToString", Type.EmptyTypes)!!
        let intToString = core.GetType("System.Int32", true)!!.GetMethod("ToString", Type.EmptyTypes)!!
        let objectHash = core.GetType("System.Object", true)!!.GetMethod("GetHashCode", Type.EmptyTypes)!!
        let covRootBuild = asm.GetType("Slots5174.CovariantRoot", true)!!.GetMethod("Build", Type.EmptyTypes)!!
        let covMidBuild = asm.GetType("Slots5174.CovariantMid", true)!!.GetMethod("Build", Type.EmptyTypes)!!
        let genRootEcho = asm.GetType("Slots5174.GenericRoot`1", true)!!.GetMethod("Echo")!!
        let genMidEcho = asm.GetType("Slots5174.GenericMid`1", true)!!.GetMethod("Echo")!!
        let hideRootName = asm.GetType("Slots5174.HideRoot", true)!!.GetMethod("Name", Type.EmptyTypes)!!
        let hideMidName = asm.GetType("Slots5174.HideMid", true)!!.GetMethod("Name", Type.EmptyTypes)!!

        var overrideSame = false
        var covariantSame = false
        var genericSame = false
        var newSlotSame = true
        var distinctSame = true
        let thrown = CountFirstChanceExceptions(
            func() {
                overrideSame = ExpressionBinder.SameClrMethodSlot(objectToString, intToString)
                covariantSame = ExpressionBinder.SameClrMethodSlot(covRootBuild, covMidBuild)
                genericSame = ExpressionBinder.SameClrMethodSlot(genRootEcho, genMidEcho)
                newSlotSame = ExpressionBinder.SameClrMethodSlot(hideRootName, hideMidName)
                distinctSame = ExpressionBinder.SameClrMethodSlot(objectToString, objectHash)
            }
        )
        Assert.Empty(thrown)
        Assert.True(overrideSame)
        // CovariantMid.Build is `virtual newslot` with a MethodImpl targeting CovariantRoot.Build:
        // its primary slot is independent of CovariantRoot.Build (#5174).
        Assert.False(covariantSame)
        Assert.True(genericSame)
        Assert.False(newSlotSame)
        Assert.False(distinctSame)
    }

    @Fact
    func Issue5174_Driver_ExplicitInterfaceNarrowing_HonorsMethodImplOverNameSuffix() {
        using let fixture = CSharpFixture(SlotsFixtureSource, assemblyName: "Slots5174Iface")
        let renamedPath = BuildRenamedExplicitInterfaceFixture(scratchDir)
        let references = RuntimeReferences().Concat([]string{fixture.AssemblyPath, renamedPath}).ToArray()
        let source = `import Slots5174
import Renamed5174

public class IfaceRunner {
    shared {
        public func CallViaI1(x I1) string {
            if x is MixedImpl {
                return x.M()
            }
            return x.M()
        }

        public func CallViaI2(x I2) string {
            if x is MixedImpl {
                return x.M()
            }
            return x.M()
        }

        public func CallRenamed(x IRenamed) string {
            if x is RenamedExplicitImpl {
                return x.Ping()
            }
            return x.Ping()
        }

        public func Run() string {
            let mixed = MixedImpl()
            let renamed = RenamedExplicitImpl()
            let renamedIface IRenamed = renamed
            return "${CallViaI1(mixed)}|${CallViaI2(mixed)}|${CallRenamed(renamed)}|${renamedIface.Ping()}"
        }
    }
}
`
        let result = CompileSource(scratchDir, "IfaceConsumer.gs", source, references)
        Assert.True(result.ExitCode == 0, result.Output)
        Assert.True(File.Exists(result.AssemblyPath), result.Output)
        IlVerifier.Verify(result.AssemblyPath, references)
        let output = InvokeStaticString(
            result.AssemblyPath,
            "Default.IfaceRunner",
            "Run",
            []string{fixture.AssemblyPath, renamedPath}
        )
        Assert.Equal("i1|i1|public|custom", output)
    }

    @Fact
    func Issue5174_HasExplicitClrInterfaceImplementation_UsesMethodImplRowsUnderMetadataLoadContext() {
        using let fixture = CSharpFixture(SlotsFixtureSource, assemblyName: "Slots5174MethodImpl")
        let renamedPath = BuildRenamedExplicitInterfaceFixture(scratchDir)
        let paths = RuntimeReferences().Concat([]string{fixture.AssemblyPath, renamedPath}).ToArray()
        using let mlc = MetadataLoadContext(PathAssemblyResolver(paths), coreAssemblyName: "System.Private.CoreLib")
        let core = mlc.CoreAssembly!!
        let slotsAsm = mlc.LoadFromAssemblyPath(fixture.AssemblyPath)
        let renamedAsm = mlc.LoadFromAssemblyPath(renamedPath)

        let mixed = slotsAsm.GetType("Slots5174.MixedImpl", true)!!
        let mixedPublicM = mixed.GetMethod("M", Type.EmptyTypes)!!
        let i1M = slotsAsm.GetType("Slots5174.I1", true)!!.GetMethod("M", Type.EmptyTypes)!!
        let i2M = slotsAsm.GetType("Slots5174.I2", true)!!.GetMethod("M", Type.EmptyTypes)!!

        // MixedImpl implements I1.M implicitly and I2.M explicitly:
        // name-suffix ".M" would falsely report I1.M as explicitly implemented.
        Assert.False(ExpressionBinder.HasExplicitClrInterfaceImplementation(mixed, mixedPublicM, i1M))
        Assert.True(ExpressionBinder.HasExplicitClrInterfaceImplementation(mixed, mixedPublicM, i2M))

        let dualBox = slotsAsm.GetType("Slots5174.DualBox", true)!!
        let dualTag = dualBox.GetMethod("Tag", Type.EmptyTypes)!!
        let openIBox = slotsAsm.GetType("Slots5174.IBox`1", true)!!
        let iBoxIntTag = openIBox
            .MakeGenericType(core.GetType("System.Int32", true)!!)
            .GetMethod("Tag", Type.EmptyTypes)!!
        let iBoxStrTag = openIBox
            .MakeGenericType(core.GetType("System.String", true)!!)
            .GetMethod("Tag", Type.EmptyTypes)!!
        Assert.False(ExpressionBinder.HasExplicitClrInterfaceImplementation(dualBox, dualTag, iBoxIntTag))
        Assert.True(ExpressionBinder.HasExplicitClrInterfaceImplementation(dualBox, dualTag, iBoxStrTag))

        // RenamedExplicitImpl implements IRenamed.Ping via a MethodImpl whose body is named "CustomBody" (no ".Ping" suffix).
        let renamedImpl = renamedAsm.GetType("Renamed5174.RenamedExplicitImpl", true)!!
        let renamedPublicPing = renamedImpl.GetMethod("Ping", Type.EmptyTypes)!!
        let iRenamedPing = renamedAsm.GetType("Renamed5174.IRenamed", true)!!.GetMethod("Ping", Type.EmptyTypes)!!
        Assert.True(
            ExpressionBinder.HasExplicitClrInterfaceImplementation(renamedImpl, renamedPublicPing, iRenamedPing)
        )
    }

    @Fact
    func Issue5174_Driver_AncestorExplicitMethodImplSupersededByDerivedReimplementation_RetainsConcreteCall() {
        let fixturePath = BuildReimplementedInterfaceFixture(scratchDir)
        let references = RuntimeReferences().Concat([]string{fixturePath}).ToArray()
        let source = `import Reimpl5174

public class ReimplRunner {
    shared {
        public func CallExplicitDerived(x IReimpl) string {
            if x is ReimplExplicitDerived {
                return x.Call()
            }
            return x.M()
        }

        public func CallImplicitDerived(x IReimpl) string {
            if x is ReimplImplicitDerived {
                return x.Call()
            }
            return x.M()
        }

        public func Run() string {
            let explicitDerived = ReimplExplicitDerived()
            let implicitDerived = ReimplImplicitDerived()
            let explicitIface IReimpl = explicitDerived
            let implicitIface IReimpl = implicitDerived
            return "${CallExplicitDerived(explicitDerived)}|${explicitIface.M()}|${CallImplicitDerived(implicitDerived)}|${implicitIface.M()}"
        }
    }
}
`
        let result = CompileSource(scratchDir, "ReimplConsumer.gs", source, references)
        Assert.True(result.ExitCode == 0, result.Output)
        Assert.True(File.Exists(result.AssemblyPath), result.Output)
        IlVerifier.Verify(result.AssemblyPath, references)
        let output = InvokeStaticString(result.AssemblyPath, "Default.ReimplRunner", "Run", []string{fixturePath})
        Assert.Equal("base-call|derived-reimpl|base-call|implicit-reimpl", output)
    }

    @Fact
    func Issue5174_Driver_HiddenMethodOnDerivedWithoutRelistingInterface_RetainsConcreteCall() {
        using let fixture = CSharpFixture(HiddenInterfaceFixtureSource, assemblyName: "HiddenIface5174")
        let references = RuntimeReferences().Concat([]string{fixture.AssemblyPath}).ToArray()
        let source = `import HiddenIface5174

public class HiddenIfaceRunner {
    shared {
        public func CallHidden(x IH1) string {
            if x is HiddenDerived {
                return x.M()
            }
            return x.M()
        }

        public func CallHiddenVirtual(x IH1) string {
            if x is HiddenVirtualDerived {
                return x.M()
            }
            return x.M()
        }

        public func Run() string {
            let d = HiddenDerived()
            let dv = HiddenVirtualDerived()
            let i1d IH1 = d
            let i1dv IH1 = dv
            return "${CallHidden(d)}|${i1d.M()}|${CallHiddenVirtual(dv)}|${i1dv.M()}"
        }
    }
}
`
        let result = CompileSource(scratchDir, "HiddenIfaceConsumer.gs", source, references)
        Assert.True(result.ExitCode == 0, result.Output)
        Assert.True(File.Exists(result.AssemblyPath), result.Output)
        IlVerifier.Verify(result.AssemblyPath, references)
        let output = InvokeStaticString(
            result.AssemblyPath,
            "Default.HiddenIfaceRunner",
            "Run",
            []string{fixture.AssemblyPath}
        )
        Assert.Equal("derived-m|base-m|derived-virtual-m|base-m", output)
    }

    @Fact
    func Issue5174_Driver_ReuseSlotMethodWithAdditionalMethodImplTarget_SatisfiesBothAbstractSlots() {
        let fixturePath = BuildReuseSlotWithMethodImplFixture(scratchDir)
        let references = RuntimeReferences().Concat([]string{fixturePath}).ToArray()
        using let mlc = MetadataLoadContext(
            PathAssemblyResolver(references),
            coreAssemblyName: "System.Private.CoreLib"
        )
        let asm = mlc.LoadFromAssemblyPath(fixturePath)
        let rootA = asm.GetType("DualSlot5174.DualRoot", true)!!.GetMethod("A", Type.EmptyTypes)!!
        let rootB = asm.GetType("DualSlot5174.DualRoot", true)!!.GetMethod("B", Type.EmptyTypes)!!
        let midA = asm
            .GetType("DualSlot5174.DualMid", true)!!
            .GetMethod("A", BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)!!
        Assert.True(ExpressionBinder.SameClrMethodSlot(midA, rootA))
        Assert.False(ExpressionBinder.SameClrMethodSlot(midA, rootB))

        let source = `import DualSlot5174

public class DualComplete : DualMid {
    public override func Pending() int32 -> 5
}

public class DualRunner {
    shared {
        public func CallAOnNarrowedRoot(r DualRoot) string {
            if r is DualLeaf {
                return r.A()
            }
            return r.A()
        }

        public func Run() string {
            let complete = DualComplete()
            let root DualRoot = complete
            let leaf = DualLeaf()
            let leafRoot DualRoot = leaf
            return "${root.A()}|${root.B()}|${complete.Pending()}|${CallAOnNarrowedRoot(leaf)}|${leafRoot.B()}"
        }
    }
}
`
        let result = CompileSource(scratchDir, "DualSlotConsumer.gs", source, references)
        Assert.True(result.ExitCode == 0, result.Output)
        Assert.True(File.Exists(result.AssemblyPath), result.Output)
        IlVerifier.Verify(result.AssemblyPath, references)
        let output = InvokeStaticString(result.AssemblyPath, "Default.DualRunner", "Run", []string{fixturePath})
        Assert.Equal("mid-a|mid-a|5|mid-a|leaf-b", output)
    }

    @Fact
    func Issue5174_Driver_ReabstractedDualSlot_ConcreteMethodImplTargetingOldBodyDoesNotClearReabstractedSlot() {
        let fixturePath = BuildReabstractedDualSlotFixture(scratchDir)
        let references = RuntimeReferences().Concat([]string{fixturePath}).ToArray()
        let source = `import ReabstractDual5174

public class Incomplete : DualMid3 { }
`
        let result = CompileSource(scratchDir, "ReabstractDualConsumer.gs", source, references)
        Assert.True(result.ExitCode != 0, result.Output)
        Assert.Contains("GS0387", result.Output, StringComparison.Ordinal)
        Assert.False(File.Exists(result.AssemblyPath), result.Output)
    }

    @Fact
    func Issue5174_Driver_NewSlotMethodWithMethodImplTarget_PreservesIndependentSlotAndDispatch() {
        let fixturePath = BuildSplitNewSlotFixture(scratchDir)
        let references = RuntimeReferences().Concat([]string{fixturePath}).ToArray()
        using let mlc = MetadataLoadContext(
            PathAssemblyResolver(references),
            coreAssemblyName: "System.Private.CoreLib"
        )
        let asm = mlc.LoadFromAssemblyPath(fixturePath)
        let rootA = asm.GetType("SplitSlot5174.SplitRoot", true)!!.GetMethod("A", Type.EmptyTypes)!!
        let midB = asm.GetType("SplitSlot5174.SplitMid", true)!!.GetMethod("B", Type.EmptyTypes)!!
        Assert.False(ExpressionBinder.SameClrMethodSlot(midB, rootA))

        let source = `import SplitSlot5174

public class SplitRunner {
    shared {
        public func CallBOnNarrowedRoot(r SplitRoot) string {
            if r is SplitLeaf {
                return r.B()
            }
            return r.A()
        }

        public func Run() string {
            let leaf = SplitLeaf()
            let root SplitRoot = leaf
            return "${CallBOnNarrowedRoot(leaf)}|${root.A()}"
        }
    }
}
`
        let result = CompileSource(scratchDir, "SplitDispatchConsumer.gs", source, references)
        Assert.True(result.ExitCode == 0, result.Output)
        Assert.True(File.Exists(result.AssemblyPath), result.Output)
        IlVerifier.Verify(result.AssemblyPath, references)
        let output = InvokeStaticString(result.AssemblyPath, "Default.SplitRunner", "Run", []string{fixturePath})
        Assert.Equal("mid-b|leaf-a", output)
    }

    @Fact
    func Issue5174_Driver_AbstractNewSlotWithMethodImplTarget_RetainsIndependentAbstractSlot() {
        let fixturePath = BuildSplitNewSlotFixture(scratchDir)
        let references = RuntimeReferences().Concat([]string{fixturePath}).ToArray()

        // AbsSplitMid2 implements only AbsSplitRoot.A via MethodImpl; AbsSplitMid.B's independent
        // abstract newslot remains unimplemented and must produce GS0387.
        let incompleteSource = `import SplitSlot5174

public class Incomplete : AbsSplitMid2 { }
`
        let incomplete = CompileSource(scratchDir, "AbsSplitIncomplete.gs", incompleteSource, references)
        Assert.True(incomplete.ExitCode != 0, incomplete.Output)
        Assert.Contains("GS0387", incomplete.Output, StringComparison.Ordinal)
        Assert.False(File.Exists(incomplete.AssemblyPath), incomplete.Output)

        let completeSource = `import SplitSlot5174

public class Complete : AbsSplitMid2 {
    public override func B() string -> "complete-b"
}

public class AbsSplitRunner {
    shared {
        public func Run() string {
            let c = Complete()
            let root AbsSplitRoot = c
            let mid AbsSplitMid = c
            return "${root.A()}|${mid.B()}"
        }
    }
}
`
        let complete = CompileSource(scratchDir, "AbsSplitComplete.gs", completeSource, references)
        Assert.True(complete.ExitCode == 0, complete.Output)
        Assert.True(File.Exists(complete.AssemblyPath), complete.Output)
        IlVerifier.Verify(complete.AssemblyPath, references)
        let output = InvokeStaticString(complete.AssemblyPath, "Default.AbsSplitRunner", "Run", []string{fixturePath})
        Assert.Equal("mid2-a|complete-b", output)
    }

    @Fact
    func Issue5174_Driver_ExplicitMethodImplPrecedenceOverReuseSlot_IndependentOfDeclarationOrder() {
        let fixturePath = BuildMethodImplOrderFixture(scratchDir)
        let references = RuntimeReferences().Concat([]string{fixturePath}).ToArray()
        let source = `import Order5174

public class Complete1 : OrderFirstMid { }
public class Complete2 : OrderSecondMid { }

public class OrderRunner {
    shared {
        public func Run() string {
            let r1 OrderRoot = Complete1()
            let r2 OrderRoot = Complete2()
            return "${r1.A()}|${r2.A()}"
        }
    }
}
`
        let result = CompileSource(scratchDir, "OrderConsumer.gs", source, references)
        Assert.True(result.ExitCode == 0, result.Output)
        Assert.True(File.Exists(result.AssemblyPath), result.Output)
        IlVerifier.Verify(result.AssemblyPath, references)
        let output = InvokeStaticString(result.AssemblyPath, "Default.OrderRunner", "Run", []string{fixturePath})
        Assert.Equal("x1|x2", output)
    }

    @Fact
    func Issue5174_Driver_PreserveBaseOverrides_PropagatesThroughCovariantReabstractionChain() {
        using let fixture = CSharpFixture(PreserveBaseOverridesFixtureSource, assemblyName: "Preserve5174")
        let references = RuntimeReferences().Concat([]string{fixture.AssemblyPath}).ToArray()
        let source = `import Preserve5174

public class PreserveComplete : PreserveLater {
    public override func Pending() int32 -> 13
}

public class PreserveRunner {
    shared {
        public func Run() string {
            let complete = PreserveComplete()
            let root PreserveRoot = complete
            let mid PreserveMid = complete
            return "${root.Build()}|${mid.Build()}|${complete.Pending()}"
        }
    }
}
`
        let result = CompileSource(scratchDir, "PreserveConsumer.gs", source, references)
        Assert.True(result.ExitCode == 0, result.Output)
        Assert.True(File.Exists(result.AssemblyPath), result.Output)
        IlVerifier.Verify(result.AssemblyPath, references)
        let output = InvokeStaticString(
            result.AssemblyPath,
            "Default.PreserveRunner",
            "Run",
            []string{fixture.AssemblyPath}
        )
        Assert.Equal("later|later|13", output)
    }

    @Fact
    func Issue5174_Driver_CustomModifierOverloads_DistinguishedInReuseSlotAndMethodImpl() {
        let fixturePath = BuildCustomModifierOverloadsFixture(scratchDir)
        let references = RuntimeReferences().Concat([]string{fixturePath}).ToArray()
        using let mlc = MetadataLoadContext(
            PathAssemblyResolver(references),
            coreAssemblyName: "System.Private.CoreLib"
        )
        let asm = mlc.LoadFromAssemblyPath(fixturePath)

        // Reuse-slot check: ModOptReuseBase declares M(int32 modopt(IsVolatile)) before M(int32).
        let reuseBase = asm.GetType("ModOpt5174.ModOptReuseBase", true)!!
        let baseMethods = reuseBase
            .GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
            .Where((m MethodInfo) -> m.Name == "M")
            .ToArray()
        Assert.Equal(2, baseMethods.Length)
        let baseModOpt = baseMethods.Single(
            (m MethodInfo) -> m.GetParameters()[0].GetOptionalCustomModifiers().Length > 0
        )
        let basePlain = baseMethods.Single(
            (m MethodInfo) -> m.GetParameters()[0].GetOptionalCustomModifiers().Length == 0
        )
        let midPlain = asm
            .GetType("ModOpt5174.ModOptReuseMid", true)!!
            .GetMethod("M", BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)!!
        Assert.False(ExpressionBinder.SameClrMethodSlot(midPlain, baseModOpt))
        Assert.True(ExpressionBinder.SameClrMethodSlot(midPlain, basePlain))

        // MemberRef MethodImpl check: ModOptGenericMid : ModOptGenericBase<int> maps ImplPlain -> plain M(int32).
        let genMid = asm.GetType("ModOpt5174.ModOptGenericMid", true)!!
        let genBaseOpen = asm.GetType("ModOpt5174.ModOptGenericBase`1", true)!!
        let genBasePlain = genBaseOpen
            .GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
            .Single((m MethodInfo) -> m.Name == "M" && m.GetParameters()[0].GetOptionalCustomModifiers().Length == 0)
        Assert.True(ClrSignatureMetadata.TryGetMethodImplRows(genMid, out var genRows))
        let resolvedRow = Assert.Single(genRows)
        Assert.Equal(genBasePlain.MetadataToken, resolvedRow.Target.MetadataToken)

        // Driver check 1: abstract M(int32 modopt) remains unimplemented on ModOptReuseMid -> must fail with GS0387.
        let incompleteReuse = CompileSource(
            scratchDir,
            "ModOptReuseIncomplete.gs",
            "import ModOpt5174\n\npublic class Incomplete : ModOptReuseMid { }\n",
            references
        )
        Assert.True(incompleteReuse.ExitCode != 0, incompleteReuse.Output)
        Assert.Contains("GS0387", incompleteReuse.Output, StringComparison.Ordinal)
        Assert.False(File.Exists(incompleteReuse.AssemblyPath), incompleteReuse.Output)

        // Driver check 2: abstract M(int32 modopt) remains unimplemented on ModOptGenericMid -> must fail with GS0387.
        let incompleteGen = CompileSource(
            scratchDir,
            "ModOptGenIncomplete.gs",
            "import ModOpt5174\n\npublic class IncompleteGen : ModOptGenericMid { }\n",
            references
        )
        Assert.True(incompleteGen.ExitCode != 0, incompleteGen.Output)
        Assert.Contains("GS0387", incompleteGen.Output, StringComparison.Ordinal)
        Assert.False(File.Exists(incompleteGen.AssemblyPath), incompleteGen.Output)
    }

    @Fact
    func Issue5174_Driver_SameFullNameTypesFromDistinctAssemblies_PreserveVirtualSlotIdentity() {
        using let asmA = CSharpFixture(HomonymArgFixtureSource, assemblyName: "HomonymA5174")
        using let asmB = CSharpFixture(HomonymArgFixtureSource, assemblyName: "HomonymB5174")
        let refA = MetadataReference.CreateFromFile(
            asmA.AssemblyPath,
            MetadataReferenceProperties(aliases: System.Collections.Immutable.ImmutableArray.Create("A"))
        )
        let refB = MetadataReference.CreateFromFile(
            asmB.AssemblyPath,
            MetadataReferenceProperties(aliases: System.Collections.Immutable.ImmutableArray.Create("B"))
        )
        using let baseLib = CSharpFixture(
            HomonymBaseFixtureSource,
            []MetadataReference{refA, refB},
            assemblyName: "HomonymBase5174"
        )
        let references = RuntimeReferences()
            .Concat([]string{asmA.AssemblyPath, asmB.AssemblyPath, baseLib.AssemblyPath})
            .ToArray()

        using let mlc = MetadataLoadContext(
            PathAssemblyResolver(references),
            coreAssemblyName: "System.Private.CoreLib"
        )
        let loadedBase = mlc.LoadFromAssemblyPath(baseLib.AssemblyPath)
        let rootType = loadedBase.GetType("Homonym5174.HomonymRoot", true)!!
        let rootMethods = rootType
            .GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
            .Where((m MethodInfo) -> m.Name == "M")
            .ToArray()
        Assert.Equal(2, rootMethods.Length)
        let rootA = rootMethods.Single(
            (m MethodInfo) -> m.GetParameters()[0].ParameterType.Assembly.GetName().Name == "HomonymA5174"
        )
        let rootB = rootMethods.Single(
            (m MethodInfo) -> m.GetParameters()[0].ParameterType.Assembly.GetName().Name == "HomonymB5174"
        )
        let midB = loadedBase
            .GetType("Homonym5174.HomonymMid", true)!!
            .GetMethod("M", BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)!!
        Assert.False(ExpressionBinder.SameClrMethodSlot(midB, rootA))
        Assert.True(ExpressionBinder.SameClrMethodSlot(midB, rootB))

        // HomonymRoot.M(HomonymA5174::SharedNs.Arg) remains abstract on HomonymMid -> must fail with GS0387.
        let incomplete = CompileSource(
            scratchDir,
            "HomonymIncomplete.gs",
            "import Homonym5174\n\npublic class Incomplete : HomonymMid { }\n",
            references
        )
        Assert.True(incomplete.ExitCode != 0, incomplete.Output)
        Assert.Contains("GS0387", incomplete.Output, StringComparison.Ordinal)
        Assert.False(File.Exists(incomplete.AssemblyPath), incomplete.Output)
    }

    @Fact
    func Issue5174_Driver_HomonymousInterfacesFromDistinctAssemblies_PreserveInterfaceIdentityAndMethodImpls() {
        using let ifaceA = CSharpFixture(HomonymIfaceFixtureSource, assemblyName: "HomonymIfaceA5174")
        using let ifaceB = CSharpFixture(HomonymIfaceFixtureSource, assemblyName: "HomonymIfaceB5174")
        let refA = MetadataReference.CreateFromFile(
            ifaceA.AssemblyPath,
            MetadataReferenceProperties(aliases: System.Collections.Immutable.ImmutableArray.Create("A"))
        )
        let refB = MetadataReference.CreateFromFile(
            ifaceB.AssemblyPath,
            MetadataReferenceProperties(aliases: System.Collections.Immutable.ImmutableArray.Create("B"))
        )
        using let implLib = CSharpFixture(
            HomonymIfaceImplFixtureSource,
            []MetadataReference{refA, refB},
            assemblyName: "HomonymIfaceImpl5174"
        )
        let allRefs = RuntimeReferences()
            .Concat([]string{ifaceA.AssemblyPath, ifaceB.AssemblyPath, implLib.AssemblyPath})
            .ToArray()

        using let mlc = MetadataLoadContext(PathAssemblyResolver(allRefs), coreAssemblyName: "System.Private.CoreLib")
        let loadedA = mlc.LoadFromAssemblyPath(ifaceA.AssemblyPath)
        let loadedB = mlc.LoadFromAssemblyPath(ifaceB.AssemblyPath)
        let loadedImpl = mlc.LoadFromAssemblyPath(implLib.AssemblyPath)
        let typeIA = loadedA.GetType("SharedIfaceNs.I", true)!!
        let typeIB = loadedB.GetType("SharedIfaceNs.I", true)!!
        let methodIAM = typeIA.GetMethod("M", Type.EmptyTypes)!!
        let methodIBM = typeIB.GetMethod("M", Type.EmptyTypes)!!
        let derived = loadedImpl.GetType("HomonymIfaceImpl5174.Derived", true)!!
        let dualExplicit = loadedImpl.GetType("HomonymIfaceImpl5174.DualExplicit", true)!!
        let dualPublicM = dualExplicit.GetMethod("M", Type.EmptyTypes)!!

        // Finding 1: Derived re-declares only B::SharedIfaceNs.I, NOT A::SharedIfaceNs.I.
        Assert.True(ClrSignatureMetadata.TryDeclaresInterfaceOrDerived(derived, typeIA, out var declaresA))
        Assert.False(declaresA)
        Assert.True(ClrSignatureMetadata.TryDeclaresInterfaceOrDerived(derived, typeIB, out var declaresB))
        Assert.True(declaresB)

        // Finding 2: DualExplicit implements BOTH A::I and B::I explicitly; both MethodImpl rows must resolve.
        Assert.True(ClrSignatureMetadata.TryGetMethodImplRows(dualExplicit, out var dualRows))
        Assert.Equal(2, dualRows.Length)
        Assert.True(ExpressionBinder.HasExplicitClrInterfaceImplementation(dualExplicit, dualPublicM, methodIAM))
        Assert.True(ExpressionBinder.HasExplicitClrInterfaceImplementation(dualExplicit, dualPublicM, methodIBM))

        // End-to-end narrowed dispatch with the complete reference closure:
        // Bridges.AsA returns A::SharedIfaceNs.I; narrowing to Derived and calling M()
        // must retain concrete dispatch ("derived-B"), not rewrite to A::I.M ("base-A").
        let consumerSource = `import HomonymIfaceImpl5174

public class HomonymIfaceRunner {
    shared {
        public func Run() string {
            let d = Derived()
            let dual = DualExplicit()
            let dAsA = Bridges.AsA(d)
            var dCall = dAsA.M()
            if dAsA is Derived {
                dCall = dAsA.M()
            }
            let dualAsA = Bridges.AsA(dual)
            var dualCall = dualAsA.M()
            if dualAsA is DualExplicit {
                dualCall = dualAsA.M()
            }
            return "${dCall}|${Bridges.CallA(d)}|${Bridges.CallB(d)}|${dualCall}|${Bridges.CallA(dual)}|${Bridges.CallB(dual)}"
        }
    }
}
`
        let result = CompileSource(scratchDir, "HomonymIfaceConsumer.gs", consumerSource, allRefs)
        Assert.True(result.ExitCode == 0, result.Output)
        Assert.True(File.Exists(result.AssemblyPath), result.Output)
        IlVerifier.Verify(result.AssemblyPath, allRefs)
        let output = InvokeStaticString(
            result.AssemblyPath,
            "Default.HomonymIfaceRunner",
            "Run",
            []string{ifaceA.AssemblyPath, ifaceB.AssemblyPath, implLib.AssemblyPath}
        )
        Assert.Equal("derived-B|base-A|derived-B|public-m|explicit-A|explicit-B", output)
    }

    @Fact
    func Issue5174_LibraryHost_UnreadableOverrideSignatureInMissingAssembly_NeverThrows() {
        let fixturePaths = BuildUnreadableOverrideFixture(scratchDir)
        let incompleteRefs = RuntimeReferences().Concat([]string{fixturePaths.LibraryPath}).ToArray()

        // Direct MLC slot resolution on methods whose return type or custom modifier lives
        // in an unreferenced assembly must fail gracefully without throwing.
        using let mlc = MetadataLoadContext(
            PathAssemblyResolver(incompleteRefs),
            coreAssemblyName: "System.Private.CoreLib"
        )
        let loaded = mlc.LoadFromAssemblyPath(fixturePaths.LibraryPath)
        let midType = loaded.GetType("Unreadable5174.MissingOverrideMid", true)!!
        let unusedMethod = midType.GetMethod(
            "Unused",
            BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
        )!!
        let modUnusedMethod = midType.GetMethod(
            "ModUnused",
            BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
        )!!
        let unusedBase = ClrSignatureMetadata.GetBaseSlotDefinition(unusedMethod)
        let modUnusedBase = ClrSignatureMetadata.GetBaseSlotDefinition(modUnusedMethod)
        Assert.NotNull(unusedBase)
        Assert.NotNull(modUnusedBase)

        // Library host binding a source subclass must not crash GetDiagnostics().
        using let resolver = ReferenceResolver.WithReferences(incompleteRefs)
        let tree = GSharpSyntaxTree.Parse(
            SourceText.From(
                "import Unreadable5174\n\npublic class Complete : MissingOverrideMid {\n    public override func Pending() int32 -> 7\n}\n",
                "UnreadableConsumer.gs"
            )
        )
        let compilation = GSharpCompilation(resolver, tree){IsLibrary = true}
        let diagnostics = compilation.GetDiagnostics()
        Assert.DoesNotContain(diagnostics, (d GSharpDiagnostic) -> d.Id == "GS0387")
    }

    @Fact
    func Issue5174_Driver_LegacyFunctionPointerCallingConventionOverloads_PreserveVirtualSlotIdentity() {
        using let fixture = CSharpFixture(
            LegacyFnPtrOverloadsFixtureSource,
            assemblyName: "LegacyFnPtr5174",
            allowUnsafe: true
        )
        let references = RuntimeReferences().Concat([]string{fixture.AssemblyPath}).ToArray()
        using let mlc = MetadataLoadContext(
            PathAssemblyResolver(references),
            coreAssemblyName: "System.Private.CoreLib"
        )
        let asm = mlc.LoadFromAssemblyPath(fixture.AssemblyPath)
        let baseType = asm.GetType("LegacyFnPtr5174.LegacyFnPtrBase", true)!!
        let baseMethods = baseType
            .GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
            .Where((m MethodInfo) -> m.Name == "M")
            .ToArray()
        Assert.Equal(2, baseMethods.Length)
        let baseCdecl = baseMethods.Single((m MethodInfo) -> m.IsAbstract)
        let baseStdcall = baseMethods.Single((m MethodInfo) -> !m.IsAbstract)
        let midStdcall = asm
            .GetType("LegacyFnPtr5174.LegacyFnPtrMid", true)!!
            .GetMethod("M", BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)!!

        var matchesCdecl = true
        var matchesStdcall = false
        let thrown = CountFirstChanceExceptions(
            func() {
                matchesCdecl = ExpressionBinder.SameClrMethodSlot(midStdcall, baseCdecl)
                matchesStdcall = ExpressionBinder.SameClrMethodSlot(midStdcall, baseStdcall)
            }
        )
        Assert.Empty(thrown)
        Assert.False(matchesCdecl)
        Assert.True(matchesStdcall)

        // Abstract Cdecl overload remains unimplemented on LegacyFnPtrMid -> must fail with GS0387.
        let incomplete = CompileSource(
            scratchDir,
            "LegacyFnPtrIncomplete.gs",
            "import LegacyFnPtr5174\n\npublic class Incomplete : LegacyFnPtrMid { }\n",
            references
        )
        Assert.True(incomplete.ExitCode != 0, incomplete.Output)
        Assert.Contains("GS0387", incomplete.Output, StringComparison.Ordinal)
        Assert.False(File.Exists(incomplete.AssemblyPath), incomplete.Output)
    }

    @Fact
    func Issue5174_Driver_ClosedGenericInterfaceImplicitCollision_RetainsConcreteCall() {
        using let fixture = CSharpFixture(IfaceCollisionFixtureSource, assemblyName: "IfaceCollision5174")
        let references = RuntimeReferences().Concat([]string{fixture.AssemblyPath}).ToArray()
        let source = `import IfaceCollision5174

public class IfaceCollisionRunner {
    shared {
        public func Dispatch(x ICollide) string {
            if x is IfaceCollideDerived[int32] {
                return x.M(42)
            }
            return x.M(42)
        }

        public func Run() string {
            let d = IfaceCollideDerived[int32]()
            let i ICollide = d
            return "${Dispatch(d)}|${i.M(42)}"
        }
    }
}
`
        let result = CompileSource(scratchDir, "IfaceCollisionConsumer.gs", source, references)
        Assert.True(result.ExitCode == 0, result.Output)
        Assert.True(File.Exists(result.AssemblyPath), result.Output)
        IlVerifier.Verify(result.AssemblyPath, references)
        let output = InvokeStaticString(
            result.AssemblyPath,
            "Default.IfaceCollisionRunner",
            "Run",
            []string{fixture.AssemblyPath}
        )
        Assert.Equal("derived-T|base-int", output)
    }

    @Fact
    func Issue5174_Driver_TwoCustomModifiersOnMethodImplMemberRef_ResolvesInReflectionOrder() {
        let fixturePath = BuildTwoCustomModifiersFixture(scratchDir)
        let references = RuntimeReferences().Concat([]string{fixturePath}).ToArray()
        using let mlc = MetadataLoadContext(
            PathAssemblyResolver(references),
            coreAssemblyName: "System.Private.CoreLib"
        )
        let asm = mlc.LoadFromAssemblyPath(fixturePath)
        let openBase = asm.GetType("TwoModOpt5174.TwoModBase`1", true)!!
        let baseMethods = openBase.GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
        let baseOrderA = baseMethods.Single(
            (m MethodInfo) -> m.Name == "M" &&
                m.GetParameters()[0].GetOptionalCustomModifiers()[0].Name == "IsConst" &&
                m.GetParameters()[0].GetOptionalCustomModifiers()[1].Name == "IsVolatile"
        )
        let baseOrderB = baseMethods.Single(
            (m MethodInfo) -> m.Name == "M" &&
                m.GetParameters()[0].GetOptionalCustomModifiers()[0].Name == "IsVolatile" &&
                m.GetParameters()[0].GetOptionalCustomModifiers()[1].Name == "IsConst"
        )
        let mid = asm.GetType("TwoModOpt5174.TwoModMid", true)!!

        let implOrderA = mid.GetMethod(
            "ImplOrderA",
            BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly
        )!!
        let implOrderB = mid.GetMethod(
            "ImplOrderB",
            BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly
        )!!

        // Both two-modifier MemberRef MethodImpl rows must resolve to their exact modifier-order
        // overloads (reflection reports custom modifiers in reverse blob order, matching
        // SignatureDecoder's inner-to-outer GetModifiedType calls).
        Assert.True(ClrSignatureMetadata.TryGetMethodImplRows(mid, out var rows, out var hasUnresolved))
        Assert.False(hasUnresolved)
        Assert.Equal(2, rows.Length)
        var targetA MethodInfo? = nil
        var targetB MethodInfo? = nil
        for row in rows {
            if row.BodyToken == implOrderA.MetadataToken {
                targetA = row.Target
            } else if row.BodyToken == implOrderB.MetadataToken {
                targetB = row.Target
            }
        }
        Assert.NotNull(targetA)
        Assert.NotNull(targetB)
        Assert.Equal(baseOrderA.MetadataToken, targetA!!.MetadataToken)
        Assert.Equal(baseOrderB.MetadataToken, targetB!!.MetadataToken)

        let completeSource = `import TwoModOpt5174

public class Complete : TwoModMid { }
`
        let completeResult = CompileSource(scratchDir, "TwoModComplete.gs", completeSource, references)
        Assert.True(completeResult.ExitCode == 0, completeResult.Output)
        Assert.True(File.Exists(completeResult.AssemblyPath), completeResult.Output)
        IlVerifier.Verify(completeResult.AssemblyPath, references)
    }

    @Fact
    func Issue5174_Driver_PreserveBaseOverrides_GrandBaseTargetStillRequiresAbstractIntermediateSlot() {
        let fixturePath = BuildPreserveGrandBaseTargetFixture(scratchDir)
        let references = RuntimeReferences().Concat([]string{fixturePath}).ToArray()
        // CoreCLR throws TypeLoadException if GrandLater.Build targets GrandRoot.Build directly and
        // bypasses abstract GrandMid.Build; G# must reject IncompleteGrand with GS0387 rather than
        // emitting an unloadable subclass.
        let bypassSource = `import PreserveGrandBase5174

public class IncompleteGrand : GrandLater {
    public override func Pending() int32 -> 42
}
`
        let bypassResult = CompileSource(scratchDir, "PreserveGrandBypass.gs", bypassSource, references)
        Assert.NotEqual(0, bypassResult.ExitCode)
        Assert.Contains("GS0387", bypassResult.Output)

        // When GrandLaterTargetsMid.Build targets GrandMid.Build (with [PreserveBaseOverrides]),
        // CoreCLR propagates the implementation upward to GrandRoot.Build and loads/runs cleanly.
        let validSource = `import PreserveGrandBase5174

public class CompleteGrand : GrandLaterTargetsMid {
    public override func Pending() int32 -> 42
}

public class GrandRunner {
    shared {
        public func Run() string {
            let c = CompleteGrand()
            return "${GrandCaller.CallRoot(c)}|${GrandCaller.CallMid(c)}|${c.Pending()}"
        }
    }
}
`
        let validResult = CompileSource(scratchDir, "PreserveGrandValid.gs", validSource, references)
        Assert.True(validResult.ExitCode == 0, validResult.Output)
        Assert.True(File.Exists(validResult.AssemblyPath), validResult.Output)
        IlVerifier.Verify(validResult.AssemblyPath, references)
        let output = InvokeStaticString(validResult.AssemblyPath, "Default.GrandRunner", "Run", []string{fixturePath})
        Assert.Equal("later-mid|later-mid|42", output)
    }

    @Fact
    func Issue5174_Driver_PrimitiveNameCollisionInMethodImplMemberRef_RejectsFakeCoreType() {
        let (fakePath, libPath) = BuildPrimitiveNameCollisionFixtures(scratchDir)
        let references = RuntimeReferences().Concat([]string{fakePath, libPath}).ToArray()
        using let mlc = MetadataLoadContext(
            PathAssemblyResolver(references),
            coreAssemblyName: "System.Private.CoreLib"
        )
        let asm = mlc.LoadFromAssemblyPath(libPath)
        let openBase = asm.GetType("PrimCollide5174.PrimBase`1", true)!!
        let baseMethods = openBase.GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
        let realIntMethod = baseMethods.Single(
            (m MethodInfo) -> m.Name == "M" &&
                m.GetParameters()[0].ParameterType.Assembly.GetName().Name != "FakeInt5174"
        )
        let mid = asm.GetType("PrimCollide5174.PrimMid", true)!!

        // A primitive-int MemberRef must resolve to M(corelib::System.Int32), never to M(FakeInt5174::System.Int32).
        Assert.True(ClrSignatureMetadata.TryGetMethodImplRows(mid, out var rows, out var hasUnresolved))
        Assert.False(hasUnresolved)
        let row = Assert.Single(rows)
        Assert.Equal(realIntMethod.MetadataToken, row.Target.MetadataToken)

        let incompleteSource = `import PrimCollide5174

public class IncompletePrim : PrimMid { }
`
        let incompleteResult = CompileSource(scratchDir, "IncompletePrim.gs", incompleteSource, references)
        Assert.NotEqual(0, incompleteResult.ExitCode)
        Assert.Contains("GS0387", incompleteResult.Output)
    }

    @Fact
    func Issue5174_Driver_NonSealedBaseNarrowingWithDerivedReimplInstance_RetainsConcreteCall() {
        let fixturePath = BuildReimplementedInterfaceFixture(scratchDir)
        let references = RuntimeReferences().Concat([]string{fixturePath}).ToArray()
        let source = `import Reimpl5174

public class NonSealedNarrowRunner {
    shared {
        private func InvokeNarrowedBase(value IReimpl) string {
            if value is ReimplBase {
                return value.Call()
            }
            return "none"
        }

        public func Run() string {
            let derived IReimpl = ReimplExplicitDerived()
            return "${InvokeNarrowedBase(derived)}|${derived.M()}"
        }
    }
}
`
        let result = CompileSource(scratchDir, "NonSealedNarrowConsumer.gs", source, references)
        Assert.True(result.ExitCode == 0, result.Output)
        Assert.True(File.Exists(result.AssemblyPath), result.Output)
        IlVerifier.Verify(result.AssemblyPath, references)
        let output = InvokeStaticString(
            result.AssemblyPath,
            "Default.NonSealedNarrowRunner",
            "Run",
            []string{fixturePath}
        )
        Assert.Equal("base-call|derived-reimpl", output)
    }

    @Fact
    func Issue5174_Driver_VarArgsCallingConventionOverloads_PreserveVirtualSlotAndMethodImplIdentity() {
        let fixturePath = BuildVarArgsOverloadsFixture(scratchDir)
        let references = RuntimeReferences().Concat([]string{fixturePath}).ToArray()
        using let mlc = MetadataLoadContext(
            PathAssemblyResolver(references),
            coreAssemblyName: "System.Private.CoreLib"
        )
        let asm = mlc.LoadFromAssemblyPath(fixturePath)

        // Part 1: ordinary reuse-slot override of M(int32, __arglist) must not match M(int32).
        let reuseBase = asm.GetType("VarArgs5174.VarArgsReuseBase", true)!!
        let reuseBaseMethods = reuseBase.GetMethods(
            BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
        )
        let reuseBaseStd = reuseBaseMethods.Single(
            (m MethodInfo) -> m.Name == "M" && (m.CallingConvention & CallingConventions.VarArgs) == 0
        )
        let reuseBaseVarArgs = reuseBaseMethods.Single(
            (m MethodInfo) -> m.Name == "M" && (m.CallingConvention & CallingConventions.VarArgs) != 0
        )
        let reuseMid = asm.GetType("VarArgs5174.VarArgsReuseMid", true)!!
        let reuseMidVarArgs = reuseMid
            .GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
            .Single((m MethodInfo) -> m.Name == "M")

        Assert.False(ExpressionBinder.SameClrMethodSlot(reuseMidVarArgs, reuseBaseStd))
        Assert.True(ExpressionBinder.SameClrMethodSlot(reuseMidVarArgs, reuseBaseVarArgs))

        // Part 2: MemberRef MethodImpl targeting M(int32, __arglist) must resolve to the VarArgs overload.
        let genBase = asm.GetType("VarArgs5174.VarArgsGenericBase`1", true)!!
        let genBaseVarArgs = genBase
            .GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
            .Single((m MethodInfo) -> m.Name == "M" && (m.CallingConvention & CallingConventions.VarArgs) != 0)
        let genMid = asm.GetType("VarArgs5174.VarArgsGenericMid", true)!!
        Assert.True(ClrSignatureMetadata.TryGetMethodImplRows(genMid, out var rows, out var hasUnresolved))
        Assert.False(hasUnresolved)
        let resolvedRow = Assert.Single(rows)
        Assert.Equal(genBaseVarArgs.MetadataToken, resolvedRow.Target.MetadataToken)

        // Both incomplete subclasses still inherit abstract standard M(int32) and must fail with GS0387.
        let reuseIncomplete = `import VarArgs5174

public class IncompleteReuseVarArgs : VarArgsReuseMid { }
`
        let reuseResult = CompileSource(scratchDir, "IncompleteReuseVarArgs.gs", reuseIncomplete, references)
        Assert.NotEqual(0, reuseResult.ExitCode)
        Assert.Contains("GS0387", reuseResult.Output)

        let genIncomplete = `import VarArgs5174

public class IncompleteGenVarArgs : VarArgsGenericMid { }
`
        let genResult = CompileSource(scratchDir, "IncompleteGenVarArgs.gs", genIncomplete, references)
        Assert.NotEqual(0, genResult.ExitCode)
        Assert.Contains("GS0387", genResult.Output)
    }

    @Fact
    func Issue5174_Driver_CovariantGenericReturnMethodImplUnderMlc_ResolvesWithoutSpuriousAbstractError() {
        using let fixture = CSharpFixture(CovariantGenericReturnFixtureSource, assemblyName: "CovariantGenRet5174")
        let references = RuntimeReferences().Concat([]string{fixture.AssemblyPath}).ToArray()
        using let mlc = MetadataLoadContext(
            PathAssemblyResolver(references),
            coreAssemblyName: "System.Private.CoreLib"
        )
        let asm = mlc.LoadFromAssemblyPath(fixture.AssemblyPath)
        let openRoot = asm.GetType("CovariantGenRet5174.GenericRetRoot`1", true)!!
        let rootBuild = openRoot.GetMethod(
            "Build",
            BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
        )!!
        let mid = asm.GetType("CovariantGenRet5174.GenericRetMid", true)!!

        ClrSignatureMetadata.ClearCache()
        let thrown = List[string]()
        let handler EventHandler[FirstChanceExceptionEventArgs] = func(_ object?, args FirstChanceExceptionEventArgs) {
            thrown.Add(args.Exception.GetType().Name)
        }
        AppDomain.CurrentDomain.FirstChanceException += handler
        try {
            Assert.True(ClrSignatureMetadata.TryGetMethodImplRows(mid, out var rows, out var hasUnresolved))
            Assert.False(hasUnresolved)
            let row = Assert.Single(rows)
            Assert.Equal(rootBuild.MetadataToken, row.Target.MetadataToken)
        } finally {
            AppDomain.CurrentDomain.FirstChanceException -= handler
        }
        Assert.Empty(thrown)

        let source = `import CovariantGenRet5174
import System.Collections.Generic

public class CompleteGenRet : GenericRetMid {
    public override func Pending() int32 -> 42
}

public class GenRetRunner {
    shared {
        public func Run() string {
            let c = CompleteGenRet()
            let r GenericRetRoot[int32] = c
            let list = List[int32](r.Build())
            return "${list.Count}|${list[0]}|${list[1]}|${c.Pending()}"
        }
    }
}
`
        let result = CompileSource(scratchDir, "CompleteGenRetConsumer.gs", source, references)
        Assert.True(result.ExitCode == 0, result.Output)
        Assert.True(File.Exists(result.AssemblyPath), result.Output)
        IlVerifier.Verify(result.AssemblyPath, references)
        let output = InvokeStaticString(
            result.AssemblyPath,
            "Default.GenRetRunner",
            "Run",
            []string{fixture.AssemblyPath}
        )
        Assert.Equal("2|7|11|42", output)
    }

    @Fact
    func Issue5174_Driver_OrdinaryOverridePropagatesThroughNoAttributeMethodImplBody() {
        let fixturePath = BuildNoAttributeMethodImplPropagationFixture(scratchDir)
        let references = RuntimeReferences().Concat([]string{fixturePath}).ToArray()
        let source = `import NoAttrProp5174

public class CompleteNoAttr : NoAttrLater {
    public override func Pending() int32 -> 42
}

public class NoAttrRunner {
    shared {
        public func Run() string {
            let c = CompleteNoAttr()
            return "${NoAttrCaller.CallA(c)}|${NoAttrCaller.CallB(c)}|${c.Pending()}"
        }
    }
}
`
        let result = CompileSource(scratchDir, "CompleteNoAttrConsumer.gs", source, references)
        Assert.True(result.ExitCode == 0, result.Output)
        Assert.True(File.Exists(result.AssemblyPath), result.Output)
        IlVerifier.Verify(result.AssemblyPath, references)
        let output = InvokeStaticString(result.AssemblyPath, "Default.NoAttrRunner", "Run", []string{fixturePath})
        Assert.Equal("later-B|later-B|42", output)
    }

    @Fact
    func Issue5174_Driver_NonGenericDerivedOverridingClosedGenericBase_UsesLastMatchMetadataOrder() {
        let fixturePath = BuildLastMatchNonGenericDerivedFixture(scratchDir)
        let references = RuntimeReferences().Concat([]string{fixturePath}).ToArray()
        using let mlc = MetadataLoadContext(
            PathAssemblyResolver(references),
            coreAssemblyName: "System.Private.CoreLib"
        )
        let asm = mlc.LoadFromAssemblyPath(fixturePath)
        let openBase = asm.GetType("LastMatch5174.LastMatchBase`1", true)!!
        let baseMethods = openBase.GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
        let baseMOfT = baseMethods.Single(
            (m MethodInfo) -> m.Name == "M" && m.GetParameters()[0].ParameterType.IsGenericParameter
        )
        let baseMOfInt = baseMethods.Single(
            (m MethodInfo) -> m.Name == "M" && !m.GetParameters()[0].ParameterType.IsGenericParameter
        )
        let mid = asm.GetType("LastMatch5174.LastMatchMid", true)!!
        let midM = mid.GetMethod("M", BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)!!

        // CoreCLR maps nongeneric Mid : Base<int> reuse-slot M(int) to the LAST matching
        // metadata slot on Base<T> (M(int)), leaving the earlier M(T) slot untouched.
        Assert.False(ExpressionBinder.SameClrMethodSlot(midM, baseMOfT))
        Assert.True(ExpressionBinder.SameClrMethodSlot(midM, baseMOfInt))

        // Because abstract Base<T>.M(T) remains unimplemented, a concrete subclass must get GS0387.
        let incompleteSource = `import LastMatch5174

public class IncompleteLastMatch : LastMatchMid { }
`
        let incompleteResult = CompileSource(scratchDir, "IncompleteLastMatch.gs", incompleteSource, references)
        Assert.NotEqual(0, incompleteResult.ExitCode)
        Assert.Contains("GS0387", incompleteResult.Output)

        // Verify runtime behavior on the concrete counterpart: CallT keeps base-T while CallInt
        // and narrowed Mid.M(1) dispatch to mid-override.
        let dispatchSource = `import LastMatch5174

public class LastMatchRunner {
    shared {
        private func DispatchNarrowed(b LastMatchConcBase[int32]) string {
            if b is LastMatchConcMid {
                return b.M(1)
            }
            return "none"
        }

        public func Run() string {
            let m = LastMatchConcMid()
            return "${LastMatchCaller.CallT(m)}|${LastMatchCaller.CallInt(m)}|${DispatchNarrowed(m)}"
        }
    }
}
`
        let dispatchResult = CompileSource(scratchDir, "LastMatchRunner.gs", dispatchSource, references)
        Assert.True(dispatchResult.ExitCode == 0, dispatchResult.Output)
        Assert.True(File.Exists(dispatchResult.AssemblyPath), dispatchResult.Output)
        IlVerifier.Verify(dispatchResult.AssemblyPath, references)
        let output = InvokeStaticString(
            dispatchResult.AssemblyPath,
            "Default.LastMatchRunner",
            "Run",
            []string{fixturePath}
        )
        Assert.Equal("base-T|mid-override|mid-override", output)
    }

    @Fact
    func Issue5174_Driver_MethodImplTargetingInheritedMemberRef_ResolvesThroughBaseWithSubstitutions() {
        let fixturePath = BuildInheritedMethodImplTargetFixture(scratchDir)
        let references = RuntimeReferences().Concat([]string{fixturePath}).ToArray()

        using let mlc = MetadataLoadContext(
            PathAssemblyResolver(references),
            coreAssemblyName: "System.Private.CoreLib"
        )
        let asm = mlc.LoadFromAssemblyPath(fixturePath)
        const flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly
        let plainRoot = asm.GetType("InheritedTarget5174.PlainRoot", true)!!
        let plainRootM = plainRoot.GetMethod("M", flags)!!
        let plainLeaf = asm.GetType("InheritedTarget5174.PlainLeaf", true)!!
        let genRoot = asm.GetType("InheritedTarget5174.GenRoot`1", true)!!
        let genRootM = genRoot.GetMethod("M", flags)!!
        let genLeaf = asm.GetType("InheritedTarget5174.GenLeaf`1", true)!!

        var plainHasRows = false
        var plainUnresolved = true
        var plainRows = default(ImmutableArray[ClrSignatureMetadata.ResolvedMethodImplRow])
        var genHasRows = false
        var genUnresolved = true
        var genRows = default(ImmutableArray[ClrSignatureMetadata.ResolvedMethodImplRow])
        let thrown = CountFirstChanceExceptions(
            func() {
                plainHasRows = ClrSignatureMetadata.TryGetMethodImplRows(plainLeaf, out plainRows, out plainUnresolved)
                genHasRows = ClrSignatureMetadata.TryGetMethodImplRows(genLeaf, out genRows, out genUnresolved)
            }
        )
        Assert.Empty(thrown)
        Assert.True(plainHasRows)
        Assert.False(plainUnresolved)
        Assert.Single(plainRows)
        Assert.Equal(plainRootM.MetadataToken, plainRows[0].Target.MetadataToken)
        Assert.True(genHasRows)
        Assert.False(genUnresolved)
        Assert.Single(genRows)
        Assert.Equal(genRootM.MetadataToken, genRows[0].Target.MetadataToken)

        let source = `import InheritedTarget5174
import System.Collections.Generic

public class PlainSub : PlainLeaf { }
public class GenSub : GenLeaf[int32] { }

public class InheritedTargetRunner {
    shared {
        public func Run() string {
            let p PlainRoot = PlainSub()
            let g = GenSub()
            return "${p.M()}|${g.M(List[int32]())}"
        }
    }
}
`
        let result = CompileSource(scratchDir, "InheritedTargetConsumer.gs", source, references)
        Assert.True(result.ExitCode == 0, result.Output)
        Assert.True(File.Exists(result.AssemblyPath), result.Output)
        IlVerifier.Verify(result.AssemblyPath, references)
        let output = InvokeStaticString(
            result.AssemblyPath,
            "Default.InheritedTargetRunner",
            "Run",
            []string{fixturePath}
        )
        Assert.Equal("plain-via-mid|gen-via-mid", output)
    }

    @Fact
    func Issue5174_Driver_PrivateVirtualNewSlotInIntermediateBase_InterceptsReuseSlotOverride() {
        let fixturePath = BuildPrivateVirtualNewSlotFixture(scratchDir)
        let references = RuntimeReferences().Concat([]string{fixturePath}).ToArray()

        using let mlc = MetadataLoadContext(
            PathAssemblyResolver(references),
            coreAssemblyName: "System.Private.CoreLib"
        )
        let asm = mlc.LoadFromAssemblyPath(fixturePath)
        const flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly
        let absRootM = asm.GetType("PrivateVirtual5174.AbsRoot", true)!!.GetMethod("M", flags)!!
        let absMidM = asm.GetType("PrivateVirtual5174.AbsMid", true)!!.GetMethod("M", flags)!!
        let absLeafM = asm.GetType("PrivateVirtual5174.AbsLeaf", true)!!.GetMethod("M", flags)!!
        let concRootM = asm.GetType("PrivateVirtual5174.ConcRoot", true)!!.GetMethod("M", flags)!!
        let concMidM = asm.GetType("PrivateVirtual5174.ConcMid", true)!!.GetMethod("M", flags)!!
        let concLeafM = asm.GetType("PrivateVirtual5174.ConcLeaf", true)!!.GetMethod("M", flags)!!

        var absMatchesMid = false
        var absMatchesRoot = false
        var concMatchesMid = false
        var concMatchesRoot = false
        let thrown = CountFirstChanceExceptions(
            func() {
                absMatchesMid = ExpressionBinder.SameClrMethodSlot(absLeafM, absMidM)
                absMatchesRoot = ExpressionBinder.SameClrMethodSlot(absLeafM, absRootM)
                concMatchesMid = ExpressionBinder.SameClrMethodSlot(concLeafM, concMidM)
                concMatchesRoot = ExpressionBinder.SameClrMethodSlot(concLeafM, concRootM)
            }
        )
        Assert.Empty(thrown)
        Assert.True(absMatchesMid)
        Assert.False(absMatchesRoot)
        Assert.True(concMatchesMid)
        Assert.False(concMatchesRoot)

        // AbsLeaf.M binds to AbsMid's private virtual newslot M, leaving AbsRoot.M unimplemented.
        let incompleteSource = `import PrivateVirtual5174

public class Incomplete : AbsLeaf { }
`
        let incomplete = CompileSource(scratchDir, "PrivateVirtualIncomplete.gs", incompleteSource, references)
        Assert.True(incomplete.ExitCode != 0, incomplete.Output)
        Assert.Contains("GS0387", incomplete.Output, StringComparison.Ordinal)
        Assert.Contains("PrivateVirtualIncomplete.gs(3,14,", incomplete.Output, StringComparison.Ordinal)
        Assert.False(File.Exists(incomplete.AssemblyPath), incomplete.Output)

        // Concrete counterpart confirms CoreCLR dispatches ConcRoot.M to root and ConcMid.M to leaf.
        let dispatchSource = `import PrivateVirtual5174

public class PrivateVirtualRunner {
    shared {
        public func Run() string {
            let leaf = ConcLeaf()
            let root ConcRoot = leaf
            return "${root.M()}|${ConcMid.CallMid(leaf)}|${leaf.M()}"
        }
    }
}
`
        let dispatch = CompileSource(scratchDir, "PrivateVirtualDispatch.gs", dispatchSource, references)
        Assert.True(dispatch.ExitCode == 0, dispatch.Output)
        Assert.True(File.Exists(dispatch.AssemblyPath), dispatch.Output)
        IlVerifier.Verify(dispatch.AssemblyPath, references)
        let output = InvokeStaticString(
            dispatch.AssemblyPath,
            "Default.PrivateVirtualRunner",
            "Run",
            []string{fixturePath}
        )
        Assert.Equal("root-public|leaf-reuse|leaf-reuse", output)
    }

    @Fact
    func Issue5174_Driver_ClosedGenericOverloadCollision_PreservesVirtualSlotIdentity() {
        using let fixture = CSharpFixture(CollisionFixtureSource, assemblyName: "Collision5174")
        let paths = RuntimeReferences().Concat([]string{fixture.AssemblyPath}).ToArray()
        using let mlc = MetadataLoadContext(PathAssemblyResolver(paths), coreAssemblyName: "System.Private.CoreLib")
        let core = mlc.CoreAssembly!!
        let asm = mlc.LoadFromAssemblyPath(fixture.AssemblyPath)
        let intType = core.GetType("System.Int32", true)!!
        let closedBase = asm.GetType("Collision5174.GenericCollisionBase`1", true)!!.MakeGenericType(intType)
        let closedDerived = asm.GetType("Collision5174.GenericCollisionDerived`1", true)!!.MakeGenericType(intType)
        let baseMethods = closedBase.GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
        let openBase = asm.GetType("Collision5174.GenericCollisionBase`1", true)!!
        let openBaseInt = openBase
            .GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
            .Single((m MethodInfo) -> m.Name == "M" && !m.GetParameters()[0].ParameterType.IsGenericParameter)
        let openBaseT = openBase
            .GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
            .Single((m MethodInfo) -> m.Name == "M" && m.GetParameters()[0].ParameterType.IsGenericParameter)
        let closedBaseInt = baseMethods.Single((m MethodInfo) -> m.MetadataToken == openBaseInt.MetadataToken)
        let closedBaseT = baseMethods.Single((m MethodInfo) -> m.MetadataToken == openBaseT.MetadataToken)
        let closedDerivedOverride = closedDerived
            .GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)
            .Single((m MethodInfo) -> m.Name == "M")

        Assert.False(ExpressionBinder.SameClrMethodSlot(closedDerivedOverride, closedBaseInt))
        Assert.True(ExpressionBinder.SameClrMethodSlot(closedDerivedOverride, closedBaseT))

        let source = `import Collision5174

public class CollisionRunner {
    shared {
        public func Dispatch(b GenericCollisionBase[int32]) string {
            if b is GenericCollisionDerived[int32] {
                return b.M(42)
            }
            return b.M(42)
        }

        public func Run() string {
            return "${Dispatch(GenericCollisionDerived[int32]())}|${Dispatch(GenericCollisionBase[int32]())}"
        }
    }
}
`
        let result = CompileSource(scratchDir, "CollisionConsumer.gs", source, paths)
        Assert.True(result.ExitCode == 0, result.Output)
        Assert.True(File.Exists(result.AssemblyPath), result.Output)
        IlVerifier.Verify(result.AssemblyPath, paths)
        let output = InvokeStaticString(
            result.AssemblyPath,
            "Default.CollisionRunner",
            "Run",
            []string{fixture.AssemblyPath}
        )
        Assert.Equal("derived-T|base-int", output)
    }

    @Fact
    func Issue5174_SameClrMethodSlot_DeepInheritanceChainOver64Overrides_ResolvesToRoot() {
        let fixturePath = BuildDeepOverrideChainFixture(scratchDir, overrideCount: 65)
        let paths = RuntimeReferences().Concat([]string{fixturePath}).ToArray()
        using let mlc = MetadataLoadContext(PathAssemblyResolver(paths), coreAssemblyName: "System.Private.CoreLib")
        let asm = mlc.LoadFromAssemblyPath(fixturePath)
        let rootM = asm.GetType("DeepSlots5174.C0", true)!!.GetMethod("M", Type.EmptyTypes)!!
        let leafM = asm.GetType("DeepSlots5174.C65", true)!!.GetMethod("M", Type.EmptyTypes)!!

        var same = false
        let thrown = CountFirstChanceExceptions(
            func() {
                same = ExpressionBinder.SameClrMethodSlot(rootM, leafM)
            }
        )
        Assert.Empty(thrown)
        Assert.True(same)
    }

    @Fact
    func Issue5174_SameClrMethodSlot_GenericFunctionPointerOverride_ResolvesUnderMetadataLoadContext() {
        using let fixture = CSharpFixture(
            FunctionPointerOverrideFixtureSource,
            assemblyName: "FnPtr5174",
            allowUnsafe: true
        )
        let paths = RuntimeReferences().Concat([]string{fixture.AssemblyPath}).ToArray()
        using let mlc = MetadataLoadContext(PathAssemblyResolver(paths), coreAssemblyName: "System.Private.CoreLib")
        let asm = mlc.LoadFromAssemblyPath(fixture.AssemblyPath)
        let baseM = asm
            .GetType("FnPtr5174.FnPtrBase", true)!!
            .GetMethod("M", BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)!!
        let derivedM = asm
            .GetType("FnPtr5174.FnPtrDerived", true)!!
            .GetMethod("M", BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly)!!

        var same = false
        let thrown = CountFirstChanceExceptions(
            func() {
                same = ExpressionBinder.SameClrMethodSlot(baseM, derivedM)
            }
        )
        Assert.True(same)
        Assert.Empty(thrown)
    }

    @Fact
    func Issue5174_Driver_ClosedGenericInterfaceRelisting_ReimplementsHiddenBaseMember() {
        using let fixture = CSharpFixture(RelistFixtureSource, assemblyName: "Relist5174")
        let references = RuntimeReferences().Concat([]string{fixture.AssemblyPath}).ToArray()
        let source = `import Relist5174

public class RelistDerived : RelistMid[int32], IRelist { }

public class RelistRunner {
    shared {
        public func Run() string {
            let d = RelistDerived()
            let iface IRelist = d
            return "${d.Read()}|${iface.Read()}"
        }
    }
}
`
        let result = CompileSource(scratchDir, "RelistConsumer.gs", source, references)
        Assert.True(result.ExitCode == 0, result.Output)
        Assert.True(File.Exists(result.AssemblyPath), result.Output)
        IlVerifier.Verify(result.AssemblyPath, references)
        let output = InvokeStaticString(
            result.AssemblyPath,
            "Default.RelistRunner",
            "Run",
            []string{fixture.AssemblyPath}
        )
        Assert.Equal("mid|mid", output)
    }

    @Fact
    func Issue5174_Driver_ClosedGenericAbstractOverloadCollision_HonorsExactBaseSlotInBothOrderings() {
        using let fixture = CSharpFixture(AbstractCollisionFixtureSource, assemblyName: "AbstractCollision5174")
        let references = RuntimeReferences().Concat([]string{fixture.AssemblyPath}).ToArray()

        // Ordering A: Base<T> declares concrete M(T) then abstract M(string); Mid<T> overrides M(T).
        // With a nullable-annotated type argument (string?), OpenDefinition is preserved so
        // SlotSignaturesMatch would collide on abstract M(string) if baseSlot identity is not authoritative.
        // Abstract M(string) remains unimplemented, so Incomplete : AbstractSecondMid[string?] must fail with GS0387.
        let orderingASource = `import AbstractCollision5174

public class Incomplete : AbstractSecondMid[string?] { }
`
        let orderingA = CompileSource(scratchDir, "AbstractCollisionA.gs", orderingASource, references)
        Assert.True(orderingA.ExitCode != 0, orderingA.Output)
        Assert.Contains("GS0387", orderingA.Output, StringComparison.Ordinal)
        Assert.False(File.Exists(orderingA.AssemblyPath), orderingA.Output)

        // Ordering B: Base<T> declares abstract M(T) then concrete M(string); Mid<T> overrides M(T).
        // No abstract slots remain, so Complete : AbstractFirstMid[string?] must compile, verify, and run.
        let orderingBSource = `import AbstractCollision5174

public class Complete : AbstractFirstMid[string?] { }

public class AbstractCollisionRunner {
    shared {
        public func Run() string {
            let c = Complete()
            return "${AbstractCollisionHelper.CallT[string?](c, "ok")}|${AbstractCollisionHelper.CallString(c, "ok")}"
        }
    }
}
`
        let orderingB = CompileSource(scratchDir, "AbstractCollisionB.gs", orderingBSource, references)
        Assert.True(orderingB.ExitCode == 0, orderingB.Output)
        Assert.True(File.Exists(orderingB.AssemblyPath), orderingB.Output)
        IlVerifier.Verify(orderingB.AssemblyPath, references)
        let output = InvokeStaticString(
            orderingB.AssemblyPath,
            "Default.AbstractCollisionRunner",
            "Run",
            []string{fixture.AssemblyPath}
        )
        Assert.Equal("mid-T|base-str", output)
    }

    @Fact
    func Issue5176_Driver_UnreadableTypeBoundConstraint_FailsClosedWithoutInvalidIL() {
        using let dependency = CSharpFixture(Constraint5176DependencySource, assemblyName: "Constraint5176.B")
        using let library = CSharpFixture(
            Constraint5176LibrarySource,
            []MetadataReference{MetadataReference.CreateFromFile(dependency.AssemblyPath)},
            assemblyName: "Constraint5176.A"
        )
        let fullRefs = RuntimeReferences().Concat([]string{library.AssemblyPath, dependency.AssemblyPath}).ToArray()
        let incompleteRefs = RuntimeReferences().Concat([]string{library.AssemblyPath}).ToArray()

        // Full reference set: legal call compiles and verifies; invalid call rejected.
        let legal = CompileSource(
            scratchDir,
            "Legal5176.gs",
            "import Constraint5176\n\nfunc Test() {\n    Api.M(Foo())\n}\n",
            fullRefs
        )
        Assert.True(legal.ExitCode == 0, legal.Output)
        IlVerifier.Verify(legal.AssemblyPath, fullRefs)

        // Missing B: Api.M(42) and Api.Class("ok") MUST fail closed (GS0647) with NO emitted assembly.
        let missingTypeBound = CompileSource(
            scratchDir,
            "MissingBound5176.gs",
            "import Constraint5176\n\nfunc Test() {\n    Api.M(42)\n}\n",
            incompleteRefs
        )
        Assert.True(missingTypeBound.ExitCode != 0, missingTypeBound.Output)
        Assert.Contains("GS0647", missingTypeBound.Output, StringComparison.Ordinal)
        Assert.False(File.Exists(missingTypeBound.AssemblyPath), missingTypeBound.Output)

        let missingClassBound = CompileSource(
            scratchDir,
            "MissingClassBound5176.gs",
            "import Constraint5176\n\nfunc Test() {\n    Api.Class(\"ok\")\n}\n",
            incompleteRefs
        )
        Assert.True(missingClassBound.ExitCode != 0, missingClassBound.Output)
        Assert.Contains("GS0647", missingClassBound.Output, StringComparison.Ordinal)
        Assert.False(File.Exists(missingClassBound.AssemblyPath), missingClassBound.Output)

        // Missing B: known special-flag violations still fail with GS0159 (#6023).
        let specialClass = CompileSource(
            scratchDir,
            "SpecialClass5176.gs",
            "import Constraint5176\n\nfunc Test() {\n    Api.Class(42)\n}\n",
            incompleteRefs
        )
        Assert.True(specialClass.ExitCode != 0, specialClass.Output)
        Assert.Contains("GS0159", specialClass.Output, StringComparison.Ordinal)
        Assert.False(File.Exists(specialClass.AssemblyPath), specialClass.Output)

        // Missing B with overload set (`Pick<T>(T) where T : IFoo` vs `Pick(object)`):
        // must fail closed with GS0647 (matching C# CS0012 / #6425) instead of emitting invalid IL
        // or silently changing overload selection. With full A+B, `Pick(object)` is selected cleanly.
        let fallbackSource = "import Constraint5176\n\npublic class PickRunner {\n    shared {\n        public func Run() int32 -> Api.Pick(42)\n    }\n}\n"
        let missingFallback = CompileSource(scratchDir, "Fallback5176Missing.gs", fallbackSource, incompleteRefs)
        Assert.True(missingFallback.ExitCode != 0, missingFallback.Output)
        Assert.Contains("GS0647", missingFallback.Output, StringComparison.Ordinal)
        Assert.False(File.Exists(missingFallback.AssemblyPath), missingFallback.Output)

        let fullFallback = CompileSource(scratchDir, "Fallback5176Full.gs", fallbackSource, fullRefs)
        Assert.True(fullFallback.ExitCode == 0, fullFallback.Output)
        Assert.True(File.Exists(fullFallback.AssemblyPath), fullFallback.Output)
        IlVerifier.Verify(fullFallback.AssemblyPath, fullRefs)

        // Missing B on open type-parameter forwarding:
        // 1) Unconstrained T into ClassBound<T> (where T : class, IFoo) must reject `class` first (GS0580).
        let unforwardedSpecial = CompileSource(
            scratchDir,
            "UnforwardedSpecial5176.gs",
            "import Constraint5176\n\nclass Bad[T] : ClassBound[T] { }\n",
            incompleteRefs
        )
        Assert.True(unforwardedSpecial.ExitCode != 0, unforwardedSpecial.Output)
        Assert.Contains("GS0580", unforwardedSpecial.Output, StringComparison.Ordinal)
        Assert.False(File.Exists(unforwardedSpecial.AssemblyPath), unforwardedSpecial.Output)

        // 2) Class-constrained T into ClassBound<T> (where T : class, IFoo) must report GS0647 (missing IFoo).
        let unforwardedTypeBound = CompileSource(
            scratchDir,
            "UnforwardedTypeBound5176.gs",
            "import Constraint5176\n\nclass NeedsIFoo[T class] : ClassBound[T] { }\n",
            incompleteRefs
        )
        Assert.True(unforwardedTypeBound.ExitCode != 0, unforwardedTypeBound.Output)
        Assert.Contains("GS0647", unforwardedTypeBound.Output, StringComparison.Ordinal)
        Assert.False(File.Exists(unforwardedTypeBound.AssemblyPath), unforwardedTypeBound.Output)
    }

    @Fact
    func Issue5176_TypeParameterForwardsDeclaredConstraints_FailsClosedAndChecksSpecialFlagsFirst() {
        using let dependency = CSharpFixture(Constraint5176DependencySource, assemblyName: "Constraint5176Unit.B")
        using let library = CSharpFixture(
            Constraint5176LibrarySource,
            []MetadataReference{MetadataReference.CreateFromFile(dependency.AssemblyPath)},
            assemblyName: "Constraint5176Unit.A"
        )
        let paths = RuntimeReferences().Concat([]string{library.AssemblyPath}).ToArray()
        using let mlc = MetadataLoadContext(PathAssemblyResolver(paths), coreAssemblyName: "System.Private.CoreLib")
        let asm = mlc.LoadFromAssemblyPath(library.AssemblyPath)
        let classBound = asm.GetType("Constraint5176.ClassBound`1", true)!!
        let typeBound = asm.GetType("Constraint5176.TypeBound`1", true)!!
        let unconstrained = TypeParameterSymbol("U", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let classConstrained = TypeParameterSymbol("C", 0, TypeParameterConstraint.Any, TypeParameterVariance.None){
            HasReferenceTypeConstraint = true
        }

        var specialFailedConstraint Type? = nil
        Assert.False(
            ClrOverloadResolution.TypeParameterForwardsDeclaredConstraints(
                classBound,
                0,
                unconstrained,
                out specialFailedConstraint,
                out _
            )
        )
        Assert.Null(specialFailedConstraint)

        var unreadableFailedConstraint Type? = nil
        Assert.False(
            ClrOverloadResolution.TypeParameterForwardsDeclaredConstraints(
                classBound,
                0,
                classConstrained,
                out unreadableFailedConstraint,
                out _
            )
        )
        Assert.NotNull(unreadableFailedConstraint)

        Assert.False(
            ClrOverloadResolution.TypeParameterForwardsDeclaredConstraints(typeBound, 0, unconstrained, out _, out _)
        )
    }

    @Fact
    func Issue5175_ImportedGenericInference_DistinguishesShadowedSameNamedTypeParameters() {
        using let fixture = CSharpFixture(Identity5175FixtureSource, assemblyName: "Identity5175Infer")
        let paths = RuntimeReferences().Concat([]string{fixture.AssemblyPath}).ToArray()
        using let mlc = MetadataLoadContext(PathAssemblyResolver(paths), coreAssemblyName: "System.Private.CoreLib")
        let core = mlc.CoreAssembly!!
        let asm = mlc.LoadFromAssemblyPath(fixture.AssemblyPath)
        let openShadow = asm.GetType("Identity5175.Shadow`1", true)!!
        let openPick = openShadow.GetMethod("Pick")!!
        let openMap = openShadow.GetMethod("Map")!!
        let intType = core.GetType("System.Int32", true)!!
        let stringType = core.GetType("System.String", true)!!
        let closedCapture = openShadow.GetNestedType("Capture")!!.MakeGenericType(intType)

        // Parameter 0 is Shadow<T>.Capture (declaring type VAR 0 named "T");
        // Parameter 1 is method Pick<T>'s MVAR 0 (ALSO named "T").
        // Keying bounds by parameter identity instead of Name must infer MVAR 0 = string without colliding with VAR 0 = int.
        Assert.True(
            ClrOverloadResolution.TryInferTypeArguments(
                openPick,
                List[Type?]{closedCapture, stringType},
                out var inferred
            )
        )
        Assert.NotNull(inferred)
        Assert.Single(inferred)
        Assert.True(ClrTypeUtilities.AreSame(stringType, inferred[0]))

        Assert.True(
            ClrOverloadResolution.TryInferDeferredLambdaParameterTypes(
                openMap,
                List[Type?]{closedCapture, stringType, nil},
                []int32{2},
                []int32{2},
                out var lambdaParams
            )
        )
        Assert.NotNull(lambdaParams)
        Assert.True(ClrTypeUtilities.AreSame(closedCapture, lambdaParams[2][0]))
        Assert.True(ClrTypeUtilities.AreSame(stringType, lambdaParams[2][1]))
    }

    @Fact
    func Issue5175_Driver_ShadowedGenericTypeParameters_CompileVerifyAndRun() {
        using let fixture = CSharpFixture(Identity5175FixtureSource, assemblyName: "Identity5175Driver")
        let references = RuntimeReferences().Concat([]string{fixture.AssemblyPath}).ToArray()
        let source = `import Identity5175

public class ShadowRunner {
    shared {
        public func RunGeneric[T](outer T) string {
            return Shadow[T]().Pick(Shadow[T].Make(outer), "answer")
        }

        public func Run() string {
            let direct = Shadow[int32]().Pick(Shadow[int32].Make(7), "direct")
            let directTypes = Probe.Types
            let generic = RunGeneric(9)
            let genericTypes = Probe.Types
            return "${direct}|${directTypes}|${generic}|${genericTypes}"
        }
    }
}
`
        let result = CompileSource(scratchDir, "ShadowConsumer.gs", source, references)
        Assert.True(result.ExitCode == 0, result.Output)
        Assert.True(File.Exists(result.AssemblyPath), result.Output)
        IlVerifier.Verify(result.AssemblyPath, references)
        let output = InvokeStaticString(
            result.AssemblyPath,
            "Default.ShadowRunner",
            "Run",
            []string{fixture.AssemblyPath}
        )
        Assert.Equal("direct|Int32|String|answer|Int32|String", output)
    }

    shared {
        private const SlotsFixtureSource string = `using System.Collections.Generic;
namespace Slots5174
{
    public abstract class CovariantRoot
    {
        public abstract object Build();
    }

    public abstract class CovariantMid : CovariantRoot
    {
        public override string Build() => "covariant";
        public abstract int Pending();
    }

    public abstract class GenericRoot<T>
    {
        public abstract T Echo(T value);
    }

    public abstract class GenericMid<U> : GenericRoot<List<U>>
    {
        public override List<U> Echo(List<U> value) => value;
        public abstract int Pending();
    }

    public class HideRoot
    {
        public virtual string Name() => "root";
    }

    public class HideMid : HideRoot
    {
        public new virtual string Name() => "hidden";
    }

    public interface I1
    {
        string M();
    }

    public interface I2
    {
        string M();
    }

    public class MixedImpl : I1, I2
    {
        public string M() => "i1";
        string I2.M() => "i2";
    }

    public interface IBox<T>
    {
        string Tag();
    }

    public class DualBox : IBox<int>, IBox<string>
    {
        public string Tag() => "int";
        string IBox<string>.Tag() => "string";
    }
}`

        private const Constraint5176DependencySource string = `namespace Constraint5176
{
    public interface IFoo { }
    public sealed class Foo : IFoo { }
}`

        private const Constraint5176LibrarySource string = `namespace Constraint5176
{
    public static class Api
    {
        public static void M<T>(T x) where T : IFoo { }
        public static void Class<T>(T x) where T : class, IFoo { }
        public static void Struct<T>(T x) where T : struct, IFoo { }
        public static void New<T>(T x) where T : IFoo, new() { }
        public static int Pick<T>(T x) where T : IFoo => 1;
        public static int Pick(object x) => 2;
    }

    public class TypeBound<T> where T : IFoo { }
    public class ClassBound<T> where T : class, IFoo { }
}`

        private const Identity5175FixtureSource string = `using System;
namespace Identity5175
{
    public static class Probe
    {
        public static string Types = "";
    }

    public class Shadow<T>
    {
        public sealed class Capture
        {
            public string Owner() => typeof(T).Name;
        }

        public static Capture Make(T value) => new Capture();

        public T Pick<T>(Capture outer, T value)
        {
            Probe.Types = outer.Owner() + "|" + typeof(T).Name;
            return value;
        }

        public int Map<T>(Capture outer, T value, Func<Capture, T, int> fn) => fn(outer, value);
    }
}`

        private func BuildRenamedExplicitInterfaceFixture(directory string) string {
            let coreAssembly = typeof(object).Assembly
            let asmName = AssemblyName("Renamed5174"){Version = Version(1, 0, 0, 0)}
            let ab = PersistedAssemblyBuilder(asmName, coreAssembly)
            let mb = ab.DefineDynamicModule("Renamed5174")
            let iface = mb.DefineType(
                "Renamed5174.IRenamed",
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract
            )
            let ifacePing = iface.DefineMethod(
                "Ping",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let createdIface = iface.CreateType()

            let impl = mb.DefineType("Renamed5174.RenamedExplicitImpl", TypeAttributes.Public | TypeAttributes.Class)
            impl.AddInterfaceImplementation(createdIface)
            let ctor = impl.DefineConstructor(MethodAttributes.Public, CallingConventions.Standard, Type.EmptyTypes)
            let ctorIl = ctor.GetILGenerator()
            ctorIl.Emit(OpCodes.Ldarg_0)
            ctorIl.Emit(OpCodes.Call, typeof(object).GetConstructor(Type.EmptyTypes)!!)
            ctorIl.Emit(OpCodes.Ret)

            // Non-suffix private MethodImpl body ("CustomBody", NOT ending in ".Ping").
            let customBody = impl.DefineMethod(
                "CustomBody",
                MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let customIl = customBody.GetILGenerator()
            customIl.Emit(OpCodes.Ldstr, "custom")
            customIl.Emit(OpCodes.Ret)
            impl.DefineMethodOverride(customBody, ifacePing)

            // Unrelated public Ping() method that does NOT implement IRenamed.Ping().
            let publicPing = impl.DefineMethod("Ping", MethodAttributes.Public, typeof(string), Type.EmptyTypes)
            let publicIl = publicPing.GetILGenerator()
            publicIl.Emit(OpCodes.Ldstr, "public")
            publicIl.Emit(OpCodes.Ret)

            impl.CreateType()
            let path = Path.Combine(directory, "Renamed5174.dll")
            ab.Save(path)
            return path
        }

        private const CollisionFixtureSource string = `namespace Collision5174
{
    public class GenericCollisionBase<T>
    {
        public virtual string M(int x) => "base-int";
        public virtual string M(T x) => "base-T";
    }

    public class GenericCollisionDerived<T> : GenericCollisionBase<T>
    {
        public override string M(T x) => "derived-T";
    }
}`

        private const FunctionPointerOverrideFixtureSource string = `namespace FnPtr5174
{
    public unsafe class FnPtrBase
    {
        public virtual void M<T>(delegate*<T, void> f) { }
    }

    public unsafe class FnPtrDerived : FnPtrBase
    {
        public override void M<U>(delegate*<U, void> f) { }
    }
}`

        private const HiddenInterfaceFixtureSource string = `namespace HiddenIface5174
{
    public interface IH1
    {
        string M();
    }

    public interface IH2
    {
        string M();
    }

    public class HiddenBase : IH1, IH2
    {
        public virtual string M() => "base-m";
        string IH2.M() => "base-h2";
    }

    public class HiddenDerived : HiddenBase
    {
        public new string M() => "derived-m";
    }

    public class HiddenVirtualDerived : HiddenBase
    {
        public new virtual string M() => "derived-virtual-m";
    }
}`

        private const RelistFixtureSource string = `namespace Relist5174
{
    public interface IRelist
    {
        string Read();
    }

    public class RelistBase<T> : IRelist
    {
        public virtual string Read() => "base";
    }

    public class RelistMid<T> : RelistBase<T>
    {
        public new string Read() => "mid";
    }
}`

        private const AbstractCollisionFixtureSource string = `namespace AbstractCollision5174
{
    public abstract class AbstractSecondBase<T>
    {
        public virtual string M(T x) => "base-T";
        public abstract string M(string x);
    }

    public abstract class AbstractSecondMid<T> : AbstractSecondBase<T>
    {
        public override string M(T x) => "mid-T";
    }

    public abstract class AbstractFirstBase<T>
    {
        public abstract string M(T x);
        public virtual string M(string x) => "base-str";
    }

    public abstract class AbstractFirstMid<T> : AbstractFirstBase<T>
    {
        public override string M(T x) => "mid-T";
    }

    public static class AbstractCollisionHelper
    {
        public static string CallT<T>(AbstractFirstBase<T> b, T x) => b.M(x);
        public static string CallString(AbstractFirstBase<string> b, string x) => b.M(x);
    }
}`

        private func BuildReimplementedInterfaceFixture(directory string) string {
            let coreAssembly = typeof(object).Assembly
            let asmName = AssemblyName("Reimpl5174"){Version = Version(1, 0, 0, 0)}
            let ab = PersistedAssemblyBuilder(asmName, coreAssembly)
            let mb = ab.DefineDynamicModule("Reimpl5174")
            let objectCtor = typeof(object).GetConstructor(Type.EmptyTypes)!!

            let iface = mb.DefineType(
                "Reimpl5174.IReimpl",
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract
            )
            let ifaceM = iface.DefineMethod(
                "M",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let createdIface = iface.CreateType()

            let baseType = mb.DefineType("Reimpl5174.ReimplBase", TypeAttributes.Public | TypeAttributes.Class)
            baseType.AddInterfaceImplementation(createdIface)
            let baseCtor = baseType.DefineConstructor(
                MethodAttributes.Public,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let baseCtorIl = baseCtor.GetILGenerator()
            baseCtorIl.Emit(OpCodes.Ldarg_0)
            baseCtorIl.Emit(OpCodes.Call, objectCtor)
            baseCtorIl.Emit(OpCodes.Ret)

            // Public virtual Call() explicitly mapped to IReimpl.M via MethodImpl.
            let baseCall = baseType.DefineMethod(
                "Call",
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let baseCallIl = baseCall.GetILGenerator()
            baseCallIl.Emit(OpCodes.Ldstr, "base-call")
            baseCallIl.Emit(OpCodes.Ret)
            baseType.DefineMethodOverride(baseCall, ifaceM)
            let createdBase = baseType.CreateType()

            // Derived 1: reimplements IReimpl.M explicitly with a different MethodImpl body.
            let explicitDerived = mb.DefineType(
                "Reimpl5174.ReimplExplicitDerived",
                TypeAttributes.Public | TypeAttributes.Class,
                createdBase
            )
            explicitDerived.AddInterfaceImplementation(createdIface)
            let edCtor = explicitDerived.DefineConstructor(
                MethodAttributes.Public,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let edCtorIl = edCtor.GetILGenerator()
            edCtorIl.Emit(OpCodes.Ldarg_0)
            edCtorIl.Emit(OpCodes.Call, baseCtor)
            edCtorIl.Emit(OpCodes.Ret)
            let derivedBody = explicitDerived.DefineMethod(
                "DerivedBody",
                MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let derivedBodyIl = derivedBody.GetILGenerator()
            derivedBodyIl.Emit(OpCodes.Ldstr, "derived-reimpl")
            derivedBodyIl.Emit(OpCodes.Ret)
            explicitDerived.DefineMethodOverride(derivedBody, ifaceM)
            explicitDerived.CreateType()

            // Derived 2: reimplements IReimpl.M implicitly by re-declaring IReimpl and defining public virtual M().
            let implicitDerived = mb.DefineType(
                "Reimpl5174.ReimplImplicitDerived",
                TypeAttributes.Public | TypeAttributes.Class,
                createdBase
            )
            implicitDerived.AddInterfaceImplementation(createdIface)
            let idCtor = implicitDerived.DefineConstructor(
                MethodAttributes.Public,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let idCtorIl = idCtor.GetILGenerator()
            idCtorIl.Emit(OpCodes.Ldarg_0)
            idCtorIl.Emit(OpCodes.Call, baseCtor)
            idCtorIl.Emit(OpCodes.Ret)
            let implicitM = implicitDerived.DefineMethod(
                "M",
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let implicitMIl = implicitM.GetILGenerator()
            implicitMIl.Emit(OpCodes.Ldstr, "implicit-reimpl")
            implicitMIl.Emit(OpCodes.Ret)
            implicitDerived.CreateType()

            let path = Path.Combine(directory, "Reimpl5174.dll")
            ab.Save(path)
            return path
        }

        private func BuildReuseSlotWithMethodImplFixture(directory string) string {
            let coreAssembly = typeof(object).Assembly
            let asmName = AssemblyName("DualSlot5174"){Version = Version(1, 0, 0, 0)}
            let ab = PersistedAssemblyBuilder(asmName, coreAssembly)
            let mb = ab.DefineDynamicModule("DualSlot5174")
            let objectCtor = typeof(object).GetConstructor(Type.EmptyTypes)!!

            let root = mb.DefineType(
                "DualSlot5174.DualRoot",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class
            )
            let rootCtor = root.DefineConstructor(MethodAttributes.Family, CallingConventions.Standard, Type.EmptyTypes)
            let rootCtorIl = rootCtor.GetILGenerator()
            rootCtorIl.Emit(OpCodes.Ldarg_0)
            rootCtorIl.Emit(OpCodes.Call, objectCtor)
            rootCtorIl.Emit(OpCodes.Ret)
            let rootA = root.DefineMethod(
                "A",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let rootB = root.DefineMethod(
                "B",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let createdRoot = root.CreateType()

            let mid = mb.DefineType(
                "DualSlot5174.DualMid",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                createdRoot
            )
            let midCtor = mid.DefineConstructor(MethodAttributes.Family, CallingConventions.Standard, Type.EmptyTypes)
            let midCtorIl = midCtor.GetILGenerator()
            midCtorIl.Emit(OpCodes.Ldarg_0)
            midCtorIl.Emit(OpCodes.Call, rootCtor)
            midCtorIl.Emit(OpCodes.Ret)

            // Concrete reuse-slot override of A() (no NewSlot) that also maps to B() via MethodImpl.
            let midA = mid.DefineMethod(
                "A",
                MethodAttributes.Public | MethodAttributes.Virtual,
                typeof(string),
                Type.EmptyTypes
            )
            let midAIl = midA.GetILGenerator()
            midAIl.Emit(OpCodes.Ldstr, "mid-a")
            midAIl.Emit(OpCodes.Ret)
            mid.DefineMethodOverride(midA, rootB)

            let midPending = mid.DefineMethod(
                "Pending",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(int32),
                Type.EmptyTypes
            )
            let createdMid = mid.CreateType()

            // Further-derived concrete class explicitly overriding only DualRoot.B().
            let leaf = mb.DefineType("DualSlot5174.DualLeaf", TypeAttributes.Public | TypeAttributes.Class, createdMid)
            let leafCtor = leaf.DefineConstructor(MethodAttributes.Public, CallingConventions.Standard, Type.EmptyTypes)
            let leafCtorIl = leafCtor.GetILGenerator()
            leafCtorIl.Emit(OpCodes.Ldarg_0)
            leafCtorIl.Emit(OpCodes.Call, midCtor)
            leafCtorIl.Emit(OpCodes.Ret)

            let leafB = leaf.DefineMethod(
                "LeafB",
                MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let leafBIl = leafB.GetILGenerator()
            leafBIl.Emit(OpCodes.Ldstr, "leaf-b")
            leafBIl.Emit(OpCodes.Ret)
            leaf.DefineMethodOverride(leafB, rootB)

            let leafPending = leaf.DefineMethod(
                "Pending",
                MethodAttributes.Public | MethodAttributes.Virtual,
                typeof(int32),
                Type.EmptyTypes
            )
            let leafPendingIl = leafPending.GetILGenerator()
            leafPendingIl.Emit(OpCodes.Ldc_I4, 11)
            leafPendingIl.Emit(OpCodes.Ret)
            leaf.DefineMethodOverride(leafPending, midPending)
            leaf.CreateType()

            let path = Path.Combine(directory, "DualSlot5174.dll")
            ab.Save(path)
            return path
        }

        private func BuildReabstractedDualSlotFixture(directory string) string {
            let coreAssembly = typeof(object).Assembly
            let asmName = AssemblyName("ReabstractDual5174"){Version = Version(1, 0, 0, 0)}
            let ab = PersistedAssemblyBuilder(asmName, coreAssembly)
            let mb = ab.DefineDynamicModule("ReabstractDual5174")
            let objectCtor = typeof(object).GetConstructor(Type.EmptyTypes)!!

            let root = mb.DefineType(
                "ReabstractDual5174.DualRoot",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class
            )
            let rootCtor = root.DefineConstructor(MethodAttributes.Family, CallingConventions.Standard, Type.EmptyTypes)
            let rootCtorIl = rootCtor.GetILGenerator()
            rootCtorIl.Emit(OpCodes.Ldarg_0)
            rootCtorIl.Emit(OpCodes.Call, objectCtor)
            rootCtorIl.Emit(OpCodes.Ret)
            root.DefineMethod(
                "A",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let rootB = root.DefineMethod(
                "B",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let createdRoot = root.CreateType()

            let mid = mb.DefineType(
                "ReabstractDual5174.DualMid",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                createdRoot
            )
            let midCtor = mid.DefineConstructor(MethodAttributes.Family, CallingConventions.Standard, Type.EmptyTypes)
            let midCtorIl = midCtor.GetILGenerator()
            midCtorIl.Emit(OpCodes.Ldarg_0)
            midCtorIl.Emit(OpCodes.Call, rootCtor)
            midCtorIl.Emit(OpCodes.Ret)
            let midA = mid.DefineMethod(
                "A",
                MethodAttributes.Public | MethodAttributes.Virtual,
                typeof(string),
                Type.EmptyTypes
            )
            let midAIl = midA.GetILGenerator()
            midAIl.Emit(OpCodes.Ldstr, "mid-a")
            midAIl.Emit(OpCodes.Ret)
            mid.DefineMethodOverride(midA, rootB)
            let createdMid = mid.CreateType()

            // Mid2 reabstracts DualRoot.B.
            let mid2 = mb.DefineType(
                "ReabstractDual5174.DualMid2",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                createdMid
            )
            let mid2Ctor = mid2.DefineConstructor(MethodAttributes.Family, CallingConventions.Standard, Type.EmptyTypes)
            let mid2CtorIl = mid2Ctor.GetILGenerator()
            mid2CtorIl.Emit(OpCodes.Ldarg_0)
            mid2CtorIl.Emit(OpCodes.Call, midCtor)
            mid2CtorIl.Emit(OpCodes.Ret)
            let reabstractB = mid2.DefineMethod(
                "B",
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual,
                typeof(string),
                Type.EmptyTypes
            )
            mid2.DefineMethodOverride(reabstractB, rootB)
            let createdMid2 = mid2.CreateType()

            // Mid3 maps a concrete MethodImpl to Mid.A (primary slot DualRoot.A); DualRoot.B stays abstract.
            let mid3 = mb.DefineType(
                "ReabstractDual5174.DualMid3",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                createdMid2
            )
            let mid3Ctor = mid3.DefineConstructor(MethodAttributes.Family, CallingConventions.Standard, Type.EmptyTypes)
            let mid3CtorIl = mid3Ctor.GetILGenerator()
            mid3CtorIl.Emit(OpCodes.Ldarg_0)
            mid3CtorIl.Emit(OpCodes.Call, mid2Ctor)
            mid3CtorIl.Emit(OpCodes.Ret)
            let mid3Body = mid3.DefineMethod(
                "OverrideA",
                MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let mid3BodyIl = mid3Body.GetILGenerator()
            mid3BodyIl.Emit(OpCodes.Ldstr, "mid3-a")
            mid3BodyIl.Emit(OpCodes.Ret)
            mid3.DefineMethodOverride(mid3Body, midA)
            mid3.CreateType()

            let path = Path.Combine(directory, "ReabstractDual5174.dll")
            ab.Save(path)
            return path
        }

        private func BuildSplitNewSlotFixture(directory string) string {
            let coreAssembly = typeof(object).Assembly
            let asmName = AssemblyName("SplitSlot5174"){Version = Version(1, 0, 0, 0)}
            let ab = PersistedAssemblyBuilder(asmName, coreAssembly)
            let mb = ab.DefineDynamicModule("SplitSlot5174")
            let objectCtor = typeof(object).GetConstructor(Type.EmptyTypes)!!

            // Part 1: Concrete newslot SplitMid.B mapped via MethodImpl to SplitRoot.A; SplitLeaf overrides only SplitRoot.A.
            let root = mb.DefineType("SplitSlot5174.SplitRoot", TypeAttributes.Public | TypeAttributes.Class)
            let rootCtor = root.DefineConstructor(MethodAttributes.Public, CallingConventions.Standard, Type.EmptyTypes)
            let rootCtorIl = rootCtor.GetILGenerator()
            rootCtorIl.Emit(OpCodes.Ldarg_0)
            rootCtorIl.Emit(OpCodes.Call, objectCtor)
            rootCtorIl.Emit(OpCodes.Ret)
            let rootA = root.DefineMethod(
                "A",
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let rootAIl = rootA.GetILGenerator()
            rootAIl.Emit(OpCodes.Ldstr, "root-a")
            rootAIl.Emit(OpCodes.Ret)
            let createdRoot = root.CreateType()

            let mid = mb.DefineType("SplitSlot5174.SplitMid", TypeAttributes.Public | TypeAttributes.Class, createdRoot)
            let midCtor = mid.DefineConstructor(MethodAttributes.Public, CallingConventions.Standard, Type.EmptyTypes)
            let midCtorIl = midCtor.GetILGenerator()
            midCtorIl.Emit(OpCodes.Ldarg_0)
            midCtorIl.Emit(OpCodes.Call, rootCtor)
            midCtorIl.Emit(OpCodes.Ret)
            let midB = mid.DefineMethod(
                "B",
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let midBIl = midB.GetILGenerator()
            midBIl.Emit(OpCodes.Ldstr, "mid-b")
            midBIl.Emit(OpCodes.Ret)
            mid.DefineMethodOverride(midB, rootA)
            let createdMid = mid.CreateType()

            let leaf = mb.DefineType(
                "SplitSlot5174.SplitLeaf",
                TypeAttributes.Public | TypeAttributes.Class,
                createdMid
            )
            let leafCtor = leaf.DefineConstructor(MethodAttributes.Public, CallingConventions.Standard, Type.EmptyTypes)
            let leafCtorIl = leafCtor.GetILGenerator()
            leafCtorIl.Emit(OpCodes.Ldarg_0)
            leafCtorIl.Emit(OpCodes.Call, midCtor)
            leafCtorIl.Emit(OpCodes.Ret)
            let leafA = leaf.DefineMethod(
                "LeafA",
                MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let leafAIl = leafA.GetILGenerator()
            leafAIl.Emit(OpCodes.Ldstr, "leaf-a")
            leafAIl.Emit(OpCodes.Ret)
            leaf.DefineMethodOverride(leafA, rootA)
            leaf.CreateType()

            // Part 2: Abstract newslot AbsSplitMid.B mapped via MethodImpl to AbsSplitRoot.A; AbsSplitMid2 implements only AbsSplitRoot.A.
            let absRoot = mb.DefineType(
                "SplitSlot5174.AbsSplitRoot",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class
            )
            let absRootCtor = absRoot.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let absRootCtorIl = absRootCtor.GetILGenerator()
            absRootCtorIl.Emit(OpCodes.Ldarg_0)
            absRootCtorIl.Emit(OpCodes.Call, objectCtor)
            absRootCtorIl.Emit(OpCodes.Ret)
            let absRootA = absRoot.DefineMethod(
                "A",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let createdAbsRoot = absRoot.CreateType()

            let absMid = mb.DefineType(
                "SplitSlot5174.AbsSplitMid",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                createdAbsRoot
            )
            let absMidCtor = absMid.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let absMidCtorIl = absMidCtor.GetILGenerator()
            absMidCtorIl.Emit(OpCodes.Ldarg_0)
            absMidCtorIl.Emit(OpCodes.Call, absRootCtor)
            absMidCtorIl.Emit(OpCodes.Ret)
            let absMidB = absMid.DefineMethod(
                "B",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            absMid.DefineMethodOverride(absMidB, absRootA)
            let createdAbsMid = absMid.CreateType()

            let absMid2 = mb.DefineType(
                "SplitSlot5174.AbsSplitMid2",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                createdAbsMid
            )
            let absMid2Ctor = absMid2.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let absMid2CtorIl = absMid2Ctor.GetILGenerator()
            absMid2CtorIl.Emit(OpCodes.Ldarg_0)
            absMid2CtorIl.Emit(OpCodes.Call, absMidCtor)
            absMid2CtorIl.Emit(OpCodes.Ret)
            let mid2ImplA = absMid2.DefineMethod(
                "ImplA",
                MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let mid2ImplAIl = mid2ImplA.GetILGenerator()
            mid2ImplAIl.Emit(OpCodes.Ldstr, "mid2-a")
            mid2ImplAIl.Emit(OpCodes.Ret)
            absMid2.DefineMethodOverride(mid2ImplA, absRootA)
            absMid2.CreateType()

            let path = Path.Combine(directory, "SplitSlot5174.dll")
            ab.Save(path)
            return path
        }

        private const PreserveBaseOverridesFixtureSource string = `namespace Preserve5174
{
    public class PreserveRoot
    {
        public virtual object Build() => "root";
    }

    public abstract class PreserveMid : PreserveRoot
    {
        public abstract override string Build();
    }

    public abstract class PreserveLater : PreserveMid
    {
        public override string Build() => "later";
        public abstract int Pending();
    }
}`

        private const HomonymArgFixtureSource string = `namespace SharedNs
{
    public sealed class Arg { }
}`

        private const HomonymBaseFixtureSource string = `extern alias A;
extern alias B;
namespace Homonym5174
{
    public abstract class HomonymRoot
    {
        public abstract string M(A::SharedNs.Arg x);
        public virtual string M(B::SharedNs.Arg x) => "base-B";
    }

    public abstract class HomonymMid : HomonymRoot
    {
        public override string M(B::SharedNs.Arg x) => "mid-B";
    }
}`

        private func BuildMethodImplOrderFixture(directory string) string {
            let coreAssembly = typeof(object).Assembly
            let asmName = AssemblyName("Order5174"){Version = Version(1, 0, 0, 0)}
            let ab = PersistedAssemblyBuilder(asmName, coreAssembly)
            let mb = ab.DefineDynamicModule("Order5174")
            let objectCtor = typeof(object).GetConstructor(Type.EmptyTypes)!!

            let root = mb.DefineType(
                "Order5174.OrderRoot",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class
            )
            let rootCtor = root.DefineConstructor(MethodAttributes.Family, CallingConventions.Standard, Type.EmptyTypes)
            let rootCtorIl = rootCtor.GetILGenerator()
            rootCtorIl.Emit(OpCodes.Ldarg_0)
            rootCtorIl.Emit(OpCodes.Call, objectCtor)
            rootCtorIl.Emit(OpCodes.Ret)
            let rootA = root.DefineMethod(
                "A",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let createdRoot = root.CreateType()

            // Declaration order 1: concrete newslot X (MethodImpl -> Root.A) declared BEFORE abstract reuse-slot A.
            let firstMid = mb.DefineType(
                "Order5174.OrderFirstMid",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                createdRoot
            )
            let fCtor = firstMid.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let fCtorIl = fCtor.GetILGenerator()
            fCtorIl.Emit(OpCodes.Ldarg_0)
            fCtorIl.Emit(OpCodes.Call, rootCtor)
            fCtorIl.Emit(OpCodes.Ret)
            let firstX = firstMid.DefineMethod(
                "X",
                MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let firstXIl = firstX.GetILGenerator()
            firstXIl.Emit(OpCodes.Ldstr, "x1")
            firstXIl.Emit(OpCodes.Ret)
            firstMid.DefineMethodOverride(firstX, rootA)
            firstMid.DefineMethod(
                "A",
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual,
                typeof(string),
                Type.EmptyTypes
            )
            firstMid.CreateType()

            // Declaration order 2: abstract reuse-slot A declared BEFORE concrete newslot X (MethodImpl -> Root.A).
            let secondMid = mb.DefineType(
                "Order5174.OrderSecondMid",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                createdRoot
            )
            let sCtor = secondMid.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let sCtorIl = sCtor.GetILGenerator()
            sCtorIl.Emit(OpCodes.Ldarg_0)
            sCtorIl.Emit(OpCodes.Call, rootCtor)
            sCtorIl.Emit(OpCodes.Ret)
            secondMid.DefineMethod(
                "A",
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual,
                typeof(string),
                Type.EmptyTypes
            )
            let secondX = secondMid.DefineMethod(
                "X",
                MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let secondXIl = secondX.GetILGenerator()
            secondXIl.Emit(OpCodes.Ldstr, "x2")
            secondXIl.Emit(OpCodes.Ret)
            secondMid.DefineMethodOverride(secondX, rootA)
            secondMid.CreateType()

            let path = Path.Combine(directory, "Order5174.dll")
            ab.Save(path)
            return path
        }

        private func BuildCustomModifierOverloadsFixture(directory string) string {
            let coreAssembly = typeof(object).Assembly
            let asmName = AssemblyName("ModOpt5174"){Version = Version(1, 0, 0, 0)}
            let ab = PersistedAssemblyBuilder(asmName, coreAssembly)
            let mb = ab.DefineDynamicModule("ModOpt5174")
            let objectCtor = typeof(object).GetConstructor(Type.EmptyTypes)!!
            let volatileMod = typeof(System.Runtime.CompilerServices.IsVolatile)

            // Part 1: Reuse-slot override against M(int32 modopt(IsVolatile)) declared before M(int32).
            let reuseBase = mb.DefineType(
                "ModOpt5174.ModOptReuseBase",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class
            )
            let rbCtor = reuseBase.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let rbCtorIl = rbCtor.GetILGenerator()
            rbCtorIl.Emit(OpCodes.Ldarg_0)
            rbCtorIl.Emit(OpCodes.Call, objectCtor)
            rbCtorIl.Emit(OpCodes.Ret)
            reuseBase.DefineMethod(
                "M",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                CallingConventions.Standard | CallingConventions.HasThis,
                typeof(string),
                nil,
                nil,
                []Type{typeof(int32)},
                nil,
                [][]Type{[]Type{volatileMod}}
            )
            let rbPlain = reuseBase.DefineMethod(
                "M",
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot,
                typeof(string),
                []Type{typeof(int32)}
            )
            let rbPlainIl = rbPlain.GetILGenerator()
            rbPlainIl.Emit(OpCodes.Ldstr, "plain-base")
            rbPlainIl.Emit(OpCodes.Ret)
            let createdReuseBase = reuseBase.CreateType()

            let reuseMid = mb.DefineType(
                "ModOpt5174.ModOptReuseMid",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                createdReuseBase
            )
            let rmCtor = reuseMid.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let rmCtorIl = rmCtor.GetILGenerator()
            rmCtorIl.Emit(OpCodes.Ldarg_0)
            rmCtorIl.Emit(OpCodes.Call, rbCtor)
            rmCtorIl.Emit(OpCodes.Ret)
            let rmPlain = reuseMid.DefineMethod(
                "M",
                MethodAttributes.Public | MethodAttributes.Virtual,
                typeof(string),
                []Type{typeof(int32)}
            )
            let rmPlainIl = rmPlain.GetILGenerator()
            rmPlainIl.Emit(OpCodes.Ldstr, "plain-mid")
            rmPlainIl.Emit(OpCodes.Ret)
            reuseMid.CreateType()

            // Part 2: MemberRef MethodImpl against generic base declaring M(int32 modopt(IsVolatile)) before M(int32).
            let genBase = mb.DefineType(
                "ModOpt5174.ModOptGenericBase`1",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class
            )
            genBase.DefineGenericParameters("T")
            let gbCtor = genBase.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let gbCtorIl = gbCtor.GetILGenerator()
            gbCtorIl.Emit(OpCodes.Ldarg_0)
            gbCtorIl.Emit(OpCodes.Call, objectCtor)
            gbCtorIl.Emit(OpCodes.Ret)
            genBase.DefineMethod(
                "M",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                CallingConventions.Standard | CallingConventions.HasThis,
                typeof(string),
                nil,
                nil,
                []Type{typeof(int32)},
                nil,
                [][]Type{[]Type{volatileMod}}
            )
            let gbPlain = genBase.DefineMethod(
                "M",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(string),
                []Type{typeof(int32)}
            )
            let createdGenBase = genBase.CreateType()
            let closedGenBase = createdGenBase.MakeGenericType(typeof(int32))
            let closedGbCtor = TypeBuilder.GetConstructor(closedGenBase, gbCtor)
            let closedGbPlain = TypeBuilder.GetMethod(closedGenBase, gbPlain)

            let genMid = mb.DefineType(
                "ModOpt5174.ModOptGenericMid",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                closedGenBase
            )
            let gmCtor = genMid.DefineConstructor(MethodAttributes.Family, CallingConventions.Standard, Type.EmptyTypes)
            let gmCtorIl = gmCtor.GetILGenerator()
            gmCtorIl.Emit(OpCodes.Ldarg_0)
            gmCtorIl.Emit(OpCodes.Call, closedGbCtor)
            gmCtorIl.Emit(OpCodes.Ret)
            let gmImpl = genMid.DefineMethod(
                "ImplPlain",
                MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.NewSlot,
                typeof(string),
                []Type{typeof(int32)}
            )
            let gmImplIl = gmImpl.GetILGenerator()
            gmImplIl.Emit(OpCodes.Ldstr, "plain-impl")
            gmImplIl.Emit(OpCodes.Ret)
            genMid.DefineMethodOverride(gmImpl, closedGbPlain)
            genMid.CreateType()

            let path = Path.Combine(directory, "ModOpt5174.dll")
            ab.Save(path)
            return path
        }

        private const HomonymIfaceFixtureSource string = `namespace SharedIfaceNs
{
    public interface I
    {
        string M();
    }
}`

        private const HomonymIfaceImplFixtureSource string = `extern alias A;
extern alias B;
namespace HomonymIfaceImpl5174
{
    public class Base : A::SharedIfaceNs.I
    {
        public virtual string M() => "base-A";
    }

    public class Derived : Base, B::SharedIfaceNs.I
    {
        public new virtual string M() => "derived-B";
    }

    public class DualExplicit : A::SharedIfaceNs.I, B::SharedIfaceNs.I
    {
        public string M() => "public-m";
        string A::SharedIfaceNs.I.M() => "explicit-A";
        string B::SharedIfaceNs.I.M() => "explicit-B";
    }

    public static class Bridges
    {
        public static A::SharedIfaceNs.I AsA(A::SharedIfaceNs.I x) => x;
        public static string CallA(A::SharedIfaceNs.I x) => x.M();
        public static string CallB(B::SharedIfaceNs.I x) => x.M();
    }
}`

        private const LegacyFnPtrOverloadsFixtureSource string = `namespace LegacyFnPtr5174
{
    public unsafe abstract class LegacyFnPtrBase
    {
        public abstract string M(delegate* unmanaged[Cdecl]<int, void> f);
        public virtual string M(delegate* unmanaged[Stdcall]<int, void> f) => "base-stdcall";
    }

    public unsafe abstract class LegacyFnPtrMid : LegacyFnPtrBase
    {
        public override string M(delegate* unmanaged[Stdcall]<int, void> f) => "mid-stdcall";
    }
}`

        private func BuildUnreadableOverrideFixture(directory string)(DependencyPath string, LibraryPath string) {
            let coreAssembly = typeof(object).Assembly
            let objectCtor = typeof(object).GetConstructor(Type.EmptyTypes)!!

            let depAsm = PersistedAssemblyBuilder(
                AssemblyName("MissingModDep5174"){Version = Version(1, 0, 0, 0)},
                coreAssembly
            )
            let depMod = depAsm.DefineDynamicModule("MissingModDep5174")
            let payload = depMod.DefineType(
                "MissingModDep5174.MissingPayload",
                TypeAttributes.Public | TypeAttributes.Class
            )
            let createdPayload = payload.CreateType()
            let missingMod = depMod.DefineType(
                "MissingModDep5174.MissingMod",
                TypeAttributes.Public | TypeAttributes.Class
            )
            let createdMissingMod = missingMod.CreateType()
            let depPath = Path.Combine(directory, "MissingModDep5174.dll")
            depAsm.Save(depPath)

            let libAsm = PersistedAssemblyBuilder(
                AssemblyName("Unreadable5174"){Version = Version(1, 0, 0, 0)},
                coreAssembly
            )
            let libMod = libAsm.DefineDynamicModule("Unreadable5174")
            let baseType = libMod.DefineType(
                "Unreadable5174.MissingOverrideBase",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class
            )
            let baseCtor = baseType.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let baseCtorIl = baseCtor.GetILGenerator()
            baseCtorIl.Emit(OpCodes.Ldarg_0)
            baseCtorIl.Emit(OpCodes.Call, objectCtor)
            baseCtorIl.Emit(OpCodes.Ret)

            let baseUnused = baseType.DefineMethod(
                "Unused",
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot,
                createdPayload,
                Type.EmptyTypes
            )
            let baseUnusedIl = baseUnused.GetILGenerator()
            baseUnusedIl.Emit(OpCodes.Ldnull)
            baseUnusedIl.Emit(OpCodes.Ret)

            let baseModUnused = baseType.DefineMethod(
                "ModUnused",
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot,
                CallingConventions.Standard | CallingConventions.HasThis,
                typeof(int32),
                nil,
                []Type{createdMissingMod},
                Type.EmptyTypes,
                nil,
                nil
            )
            let baseModUnusedIl = baseModUnused.GetILGenerator()
            baseModUnusedIl.Emit(OpCodes.Ldc_I4_1)
            baseModUnusedIl.Emit(OpCodes.Ret)

            baseType.DefineMethod(
                "Pending",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(int32),
                Type.EmptyTypes
            )
            let createdBase = baseType.CreateType()

            let midType = libMod.DefineType(
                "Unreadable5174.MissingOverrideMid",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                createdBase
            )
            let midCtor = midType.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let midCtorIl = midCtor.GetILGenerator()
            midCtorIl.Emit(OpCodes.Ldarg_0)
            midCtorIl.Emit(OpCodes.Call, baseCtor)
            midCtorIl.Emit(OpCodes.Ret)

            let midUnused = midType.DefineMethod(
                "Unused",
                MethodAttributes.Public | MethodAttributes.Virtual,
                createdPayload,
                Type.EmptyTypes
            )
            let midUnusedIl = midUnused.GetILGenerator()
            midUnusedIl.Emit(OpCodes.Ldnull)
            midUnusedIl.Emit(OpCodes.Ret)

            let midModUnused = midType.DefineMethod(
                "ModUnused",
                MethodAttributes.Public | MethodAttributes.Virtual,
                CallingConventions.Standard | CallingConventions.HasThis,
                typeof(int32),
                nil,
                []Type{createdMissingMod},
                Type.EmptyTypes,
                nil,
                nil
            )
            let midModUnusedIl = midModUnused.GetILGenerator()
            midModUnusedIl.Emit(OpCodes.Ldc_I4_2)
            midModUnusedIl.Emit(OpCodes.Ret)
            midType.CreateType()

            let libPath = Path.Combine(directory, "Unreadable5174.dll")
            libAsm.Save(libPath)
            return (depPath, libPath)
        }

        private const IfaceCollisionFixtureSource string = `namespace IfaceCollision5174
{
    public interface ICollide
    {
        string M(int x);
    }

    public class IfaceCollideBase<T> : ICollide
    {
        public virtual string M(T x) => "base-T";
        public virtual string M(int x) => "base-int";
    }

    public class IfaceCollideDerived<T> : IfaceCollideBase<T>
    {
        public override string M(T x) => "derived-T";
    }
}`

        private func BuildTwoCustomModifiersFixture(directory string) string {
            let metadata = MetadataBuilder()
            let ilBuilder = BlobBuilder()
            let methodBodies = MethodBodyStreamEncoder(ilBuilder)
            metadata.AddModule(
                0,
                metadata.GetOrAddString("TwoModOpt5174.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("TwoModOpt5174"),
                Version(1, 0, 0, 0),
                StringHandle(),
                BlobHandle(),
                cast[AssemblyFlags](0),
                AssemblyHashAlgorithm.None
            )
            let runtime = metadata.AddAssemblyReference(
                metadata.GetOrAddString("System.Runtime"),
                Version(10, 0, 0, 0),
                StringHandle(),
                BlobHandle(),
                cast[AssemblyFlags](0),
                BlobHandle()
            )
            let objectRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )
            let isVolatileRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System.Runtime.CompilerServices"),
                metadata.GetOrAddString("IsVolatile")
            )
            let isConstRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System.Runtime.CompilerServices"),
                metadata.GetOrAddString("IsConst")
            )

            let voidNoArgsSig = BlobBuilder()
            BlobEncoder(voidNoArgsSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (_ ParametersEncoder) -> { }
            )
            let voidNoArgsBlob = metadata.GetOrAddBlob(voidNoArgsSig)
            let objectCtorRef = metadata.AddMemberReference(objectRef, metadata.GetOrAddString(".ctor"), voidNoArgsBlob)

            // Signature A: instance void M(int32 modopt(IsVolatile) modopt(IsConst))
            // Blob order: outer IsVolatile, inner IsConst -> reflection order: [IsConst, IsVolatile].
            let orderASig = BlobBuilder()
            BlobEncoder(orderASig).MethodSignature(isInstanceMethod: true).Parameters(
                1,
                (r ReturnTypeEncoder) -> r.Void(),
                func(p ParametersEncoder) {
                    let paramType = p.AddParameter().Type()
                    paramType
                        .CustomModifiers()
                        .AddModifier(isVolatileRef, isOptional: true)
                        .AddModifier(isConstRef, isOptional: true)
                    paramType.Int32()
                }
            )
            let orderABlob = metadata.GetOrAddBlob(orderASig)

            // Signature B: instance void M(int32 modopt(IsConst) modopt(IsVolatile))
            // Blob order: outer IsConst, inner IsVolatile -> reflection order: [IsVolatile, IsConst].
            let orderBSig = BlobBuilder()
            BlobEncoder(orderBSig).MethodSignature(isInstanceMethod: true).Parameters(
                1,
                (r ReturnTypeEncoder) -> r.Void(),
                func(p ParametersEncoder) {
                    let paramType = p.AddParameter().Type()
                    paramType
                        .CustomModifiers()
                        .AddModifier(isConstRef, isOptional: true)
                        .AddModifier(isVolatileRef, isOptional: true)
                    paramType.Int32()
                }
            )
            let orderBBlob = metadata.GetOrAddBlob(orderBSig)

            // TypeDefinitions: <Module> (1), TwoModBase`1 (2), TwoModMid (3)
            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let baseTypeDef = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                metadata.GetOrAddString("TwoModOpt5174"),
                metadata.GetOrAddString("TwoModBase`1"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddGenericParameter(baseTypeDef, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)

            // Closed base TypeSpec: TwoModBase`1<int32>
            let closedBaseSpecSig = BlobBuilder()
            let instEncoder = BlobEncoder(closedBaseSpecSig)
                .TypeSpecificationSignature()
                .GenericInstantiation(baseTypeDef, 1, isValueType: false)
            instEncoder.AddArgument().Int32()
            let closedBaseSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(closedBaseSpecSig))

            let baseCtorRef = metadata.AddMemberReference(
                closedBaseSpec,
                metadata.GetOrAddString(".ctor"),
                voidNoArgsBlob
            )
            let baseOrderARef = metadata.AddMemberReference(closedBaseSpec, metadata.GetOrAddString("M"), orderABlob)
            let baseOrderBRef = metadata.AddMemberReference(closedBaseSpec, metadata.GetOrAddString("M"), orderBBlob)

            // Methods on TwoModBase`1 (tokens 1..3)
            let baseCtorIl = InstructionEncoder(BlobBuilder())
            baseCtorIl.LoadArgument(0)
            baseCtorIl.Call(objectCtorRef)
            baseCtorIl.OpCode(ILOpCode.Ret)
            let baseCtorRva = methodBodies.AddMethodBody(baseCtorIl)
            metadata.AddMethodDefinition(
                MethodAttributes.Family | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL,
                metadata.GetOrAddString(".ctor"),
                voidNoArgsBlob,
                baseCtorRva,
                MetadataTokens.ParameterHandle(1)
            )
            metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("M"),
                orderABlob,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("M"),
                orderBBlob,
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            // TwoModMid : TwoModBase`1<int32> (methods 4..6)
            let midTypeDef = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                metadata.GetOrAddString("TwoModOpt5174"),
                metadata.GetOrAddString("TwoModMid"),
                closedBaseSpec,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(4)
            )
            let midCtorIl = InstructionEncoder(BlobBuilder())
            midCtorIl.LoadArgument(0)
            midCtorIl.Call(baseCtorRef)
            midCtorIl.OpCode(ILOpCode.Ret)
            let midCtorRva = methodBodies.AddMethodBody(midCtorIl)
            metadata.AddMethodDefinition(
                MethodAttributes.Family | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL,
                metadata.GetOrAddString(".ctor"),
                voidNoArgsBlob,
                midCtorRva,
                MetadataTokens.ParameterHandle(1)
            )
            let retIl = InstructionEncoder(BlobBuilder())
            retIl.OpCode(ILOpCode.Ret)
            let implOrderARva = methodBodies.AddMethodBody(retIl)
            let implOrderADef = metadata.AddMethodDefinition(
                MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("ImplOrderA"),
                orderABlob,
                implOrderARva,
                MetadataTokens.ParameterHandle(1)
            )
            let implOrderBRva = methodBodies.AddMethodBody(retIl)
            let implOrderBDef = metadata.AddMethodDefinition(
                MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("ImplOrderB"),
                orderBBlob,
                implOrderBRva,
                MetadataTokens.ParameterHandle(1)
            )
            metadata.AddMethodImplementation(midTypeDef, implOrderADef, baseOrderARef)
            metadata.AddMethodImplementation(midTypeDef, implOrderBDef, baseOrderBRef)

            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                ilBuilder
            )
            let peBlob = BlobBuilder()
            peBuilder.Serialize(peBlob)
            let path = Path.Combine(directory, "TwoModOpt5174.dll")
            File.WriteAllBytes(path, peBlob.ToArray())
            return path
        }

        private func BuildPreserveGrandBaseTargetFixture(directory string) string {
            let coreAssembly = typeof(object).Assembly
            let asmName = AssemblyName("PreserveGrandBase5174"){Version = Version(1, 0, 0, 0)}
            let ab = PersistedAssemblyBuilder(asmName, coreAssembly)
            let mb = ab.DefineDynamicModule("PreserveGrandBase5174")
            let objectCtor = typeof(object).GetConstructor(Type.EmptyTypes)!!
            let preserveAttrCtor = typeof(
                System.Runtime.CompilerServices.PreserveBaseOverridesAttribute
            ).GetConstructor(Type.EmptyTypes)!!

            // GrandRoot: concrete virtual object Build()
            let root = mb.DefineType("PreserveGrandBase5174.GrandRoot", TypeAttributes.Public | TypeAttributes.Class)
            let rootCtor = root.DefineConstructor(MethodAttributes.Public, CallingConventions.Standard, Type.EmptyTypes)
            let rootCtorIl = rootCtor.GetILGenerator()
            rootCtorIl.Emit(OpCodes.Ldarg_0)
            rootCtorIl.Emit(OpCodes.Call, objectCtor)
            rootCtorIl.Emit(OpCodes.Ret)
            let rootBuild = root.DefineMethod(
                "Build",
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot,
                typeof(object),
                Type.EmptyTypes
            )
            let rootBuildIl = rootBuild.GetILGenerator()
            rootBuildIl.Emit(OpCodes.Ldstr, "root")
            rootBuildIl.Emit(OpCodes.Ret)
            let createdRoot = root.CreateType()

            // GrandMid : GrandRoot — abstract covariant newslot Build() : string
            // marked [PreserveBaseOverrides] with MethodImpl targeting GrandRoot.Build.
            let mid = mb.DefineType(
                "PreserveGrandBase5174.GrandMid",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                createdRoot
            )
            let midCtor = mid.DefineConstructor(MethodAttributes.Family, CallingConventions.Standard, Type.EmptyTypes)
            let midCtorIl = midCtor.GetILGenerator()
            midCtorIl.Emit(OpCodes.Ldarg_0)
            midCtorIl.Emit(OpCodes.Call, rootCtor)
            midCtorIl.Emit(OpCodes.Ret)
            let midBuild = mid.DefineMethod(
                "Build",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            midBuild.SetCustomAttribute(CustomAttributeBuilder(preserveAttrCtor, Array.Empty[object?]()))
            mid.DefineMethodOverride(midBuild, rootBuild)
            let createdMid = mid.CreateType()

            // GrandLater : GrandMid — concrete covariant newslot Build() : string
            // marked [PreserveBaseOverrides] with MethodImpl targeting GrandRoot.Build directly (not GrandMid.Build!),
            // plus abstract Pending().
            let later = mb.DefineType(
                "PreserveGrandBase5174.GrandLater",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                createdMid
            )
            let laterCtor = later.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let laterCtorIl = laterCtor.GetILGenerator()
            laterCtorIl.Emit(OpCodes.Ldarg_0)
            laterCtorIl.Emit(OpCodes.Call, midCtor)
            laterCtorIl.Emit(OpCodes.Ret)
            let laterBuild = later.DefineMethod(
                "Build",
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            laterBuild.SetCustomAttribute(CustomAttributeBuilder(preserveAttrCtor, Array.Empty[object?]()))
            let laterBuildIl = laterBuild.GetILGenerator()
            laterBuildIl.Emit(OpCodes.Ldstr, "later")
            laterBuildIl.Emit(OpCodes.Ret)
            later.DefineMethodOverride(laterBuild, rootBuild)
            later.DefineMethod(
                "Pending",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(int32),
                Type.EmptyTypes
            )
            later.CreateType()

            // GrandLaterTargetsMid : GrandMid — concrete covariant newslot Build() : string
            // marked [PreserveBaseOverrides] targeting GrandMid.Build (valid upward unification).
            let laterMid = mb.DefineType(
                "PreserveGrandBase5174.GrandLaterTargetsMid",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                createdMid
            )
            let laterMidCtor = laterMid.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let laterMidCtorIl = laterMidCtor.GetILGenerator()
            laterMidCtorIl.Emit(OpCodes.Ldarg_0)
            laterMidCtorIl.Emit(OpCodes.Call, midCtor)
            laterMidCtorIl.Emit(OpCodes.Ret)
            let laterMidBuild = laterMid.DefineMethod(
                "Build",
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            laterMidBuild.SetCustomAttribute(CustomAttributeBuilder(preserveAttrCtor, Array.Empty[object?]()))
            let laterMidBuildIl = laterMidBuild.GetILGenerator()
            laterMidBuildIl.Emit(OpCodes.Ldstr, "later-mid")
            laterMidBuildIl.Emit(OpCodes.Ret)
            laterMid.DefineMethodOverride(laterMidBuild, midBuild)
            laterMid.DefineMethod(
                "Pending",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(int32),
                Type.EmptyTypes
            )
            laterMid.CreateType()

            let caller = mb.DefineType(
                "PreserveGrandBase5174.GrandCaller",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Sealed | TypeAttributes.Class
            )
            let callRoot = caller.DefineMethod(
                "CallRoot",
                MethodAttributes.Public | MethodAttributes.Static,
                typeof(object),
                []Type{createdRoot}
            )
            let callRootIl = callRoot.GetILGenerator()
            callRootIl.Emit(OpCodes.Ldarg_0)
            callRootIl.Emit(OpCodes.Callvirt, rootBuild)
            callRootIl.Emit(OpCodes.Ret)
            let callMid = caller.DefineMethod(
                "CallMid",
                MethodAttributes.Public | MethodAttributes.Static,
                typeof(string),
                []Type{createdMid}
            )
            let callMidIl = callMid.GetILGenerator()
            callMidIl.Emit(OpCodes.Ldarg_0)
            callMidIl.Emit(OpCodes.Callvirt, midBuild)
            callMidIl.Emit(OpCodes.Ret)
            caller.CreateType()

            let path = Path.Combine(directory, "PreserveGrandBase5174.dll")
            ab.Save(path)
            return path
        }

        private func BuildPrimitiveNameCollisionFixtures(directory string)(FakePath string, LibPath string) {
            let coreAssembly = typeof(object).Assembly
            let objectCtor = typeof(object).GetConstructor(Type.EmptyTypes)!!

            // Unrelated assembly defining System.Int32.
            let fakeAsm = PersistedAssemblyBuilder(
                AssemblyName("FakeInt5174"){Version = Version(1, 0, 0, 0)},
                coreAssembly
            )
            let fakeMod = fakeAsm.DefineDynamicModule("FakeInt5174")
            let fakeInt = fakeMod.DefineType("System.Int32", TypeAttributes.Public | TypeAttributes.Class)
            let fakeCtor = fakeInt.DefineConstructor(
                MethodAttributes.Public,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let fakeCtorIl = fakeCtor.GetILGenerator()
            fakeCtorIl.Emit(OpCodes.Ldarg_0)
            fakeCtorIl.Emit(OpCodes.Call, objectCtor)
            fakeCtorIl.Emit(OpCodes.Ret)
            let createdFakeInt = fakeInt.CreateType()
            let fakePath = Path.Combine(directory, "FakeInt5174.dll")
            fakeAsm.Save(fakePath)

            // Generic base declaring abstract M(FakeInt5174::System.Int32) BEFORE concrete M(int32),
            // and derived PrimMid : PrimBase<int32> explicitly implementing concrete M(int32) via MemberRef.
            let libAsm = PersistedAssemblyBuilder(
                AssemblyName("PrimCollide5174"){Version = Version(1, 0, 0, 0)},
                coreAssembly
            )
            let libMod = libAsm.DefineDynamicModule("PrimCollide5174")
            let genBase = libMod.DefineType(
                "PrimCollide5174.PrimBase`1",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class
            )
            genBase.DefineGenericParameters("T")
            let gbCtor = genBase.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let gbCtorIl = gbCtor.GetILGenerator()
            gbCtorIl.Emit(OpCodes.Ldarg_0)
            gbCtorIl.Emit(OpCodes.Call, objectCtor)
            gbCtorIl.Emit(OpCodes.Ret)
            genBase.DefineMethod(
                "M",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(string),
                []Type{createdFakeInt}
            )
            let gbRealInt = genBase.DefineMethod(
                "M",
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot,
                typeof(string),
                []Type{typeof(int32)}
            )
            let gbRealIntIl = gbRealInt.GetILGenerator()
            gbRealIntIl.Emit(OpCodes.Ldstr, "base-real-int")
            gbRealIntIl.Emit(OpCodes.Ret)
            let createdBase = genBase.CreateType()
            let closedBase = createdBase.MakeGenericType(typeof(int32))
            let closedCtor = TypeBuilder.GetConstructor(closedBase, gbCtor)
            let closedRealInt = TypeBuilder.GetMethod(closedBase, gbRealInt)

            let mid = libMod.DefineType(
                "PrimCollide5174.PrimMid",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                closedBase
            )
            let midCtor = mid.DefineConstructor(MethodAttributes.Family, CallingConventions.Standard, Type.EmptyTypes)
            let midCtorIl = midCtor.GetILGenerator()
            midCtorIl.Emit(OpCodes.Ldarg_0)
            midCtorIl.Emit(OpCodes.Call, closedCtor)
            midCtorIl.Emit(OpCodes.Ret)
            let midImpl = mid.DefineMethod(
                "ImplRealInt",
                MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.NewSlot,
                typeof(string),
                []Type{typeof(int32)}
            )
            let midImplIl = midImpl.GetILGenerator()
            midImplIl.Emit(OpCodes.Ldstr, "mid-real-int")
            midImplIl.Emit(OpCodes.Ret)
            mid.DefineMethodOverride(midImpl, closedRealInt)
            mid.CreateType()

            let libPath = Path.Combine(directory, "PrimCollide5174.dll")
            libAsm.Save(libPath)
            return (fakePath, libPath)
        }

        private const CovariantGenericReturnFixtureSource string = `using System.Collections.Generic;

namespace CovariantGenRet5174
{
    public abstract class GenericRetRoot<T>
    {
        public abstract IEnumerable<T> Build();
    }

    public abstract class GenericRetMid : GenericRetRoot<int>
    {
        public override List<int> Build() => new List<int> { 7, 11 };
        public abstract int Pending();
    }
}`

        private func BuildVarArgsOverloadsFixture(directory string) string {
            let coreAssembly = typeof(object).Assembly
            let asmName = AssemblyName("VarArgs5174"){Version = Version(1, 0, 0, 0)}
            let ab = PersistedAssemblyBuilder(asmName, coreAssembly)
            let mb = ab.DefineDynamicModule("VarArgs5174")
            let objectCtor = typeof(object).GetConstructor(Type.EmptyTypes)!!

            // Part 1: ordinary reuse-slot override against M(int32) (Standard) declared before M(int32, __arglist) (VarArgs).
            let reuseBase = mb.DefineType(
                "VarArgs5174.VarArgsReuseBase",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class
            )
            let rbCtor = reuseBase.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let rbCtorIl = rbCtor.GetILGenerator()
            rbCtorIl.Emit(OpCodes.Ldarg_0)
            rbCtorIl.Emit(OpCodes.Call, objectCtor)
            rbCtorIl.Emit(OpCodes.Ret)
            reuseBase.DefineMethod(
                "M",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                CallingConventions.Standard | CallingConventions.HasThis,
                typeof(string),
                []Type{typeof(int32)}
            )
            let rbVarArgs = reuseBase.DefineMethod(
                "M",
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot,
                CallingConventions.VarArgs | CallingConventions.HasThis,
                typeof(string),
                []Type{typeof(int32)}
            )
            let rbVarArgsIl = rbVarArgs.GetILGenerator()
            rbVarArgsIl.Emit(OpCodes.Ldstr, "base-varargs")
            rbVarArgsIl.Emit(OpCodes.Ret)
            let createdReuseBase = reuseBase.CreateType()

            let reuseMid = mb.DefineType(
                "VarArgs5174.VarArgsReuseMid",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                createdReuseBase
            )
            let rmCtor = reuseMid.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let rmCtorIl = rmCtor.GetILGenerator()
            rmCtorIl.Emit(OpCodes.Ldarg_0)
            rmCtorIl.Emit(OpCodes.Call, rbCtor)
            rmCtorIl.Emit(OpCodes.Ret)
            let rmVarArgs = reuseMid.DefineMethod(
                "M",
                MethodAttributes.Public | MethodAttributes.Virtual,
                CallingConventions.VarArgs | CallingConventions.HasThis,
                typeof(string),
                []Type{typeof(int32)}
            )
            let rmVarArgsIl = rmVarArgs.GetILGenerator()
            rmVarArgsIl.Emit(OpCodes.Ldstr, "mid-varargs")
            rmVarArgsIl.Emit(OpCodes.Ret)
            reuseMid.CreateType()

            // Part 2: MemberRef MethodImpl against generic base declaring abstract M(int32) before concrete M(int32, __arglist).
            let genBase = mb.DefineType(
                "VarArgs5174.VarArgsGenericBase`1",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class
            )
            genBase.DefineGenericParameters("T")
            let gbCtor = genBase.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let gbCtorIl = gbCtor.GetILGenerator()
            gbCtorIl.Emit(OpCodes.Ldarg_0)
            gbCtorIl.Emit(OpCodes.Call, objectCtor)
            gbCtorIl.Emit(OpCodes.Ret)
            genBase.DefineMethod(
                "M",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                CallingConventions.Standard | CallingConventions.HasThis,
                typeof(string),
                []Type{typeof(int32)}
            )
            let gbVarArgs = genBase.DefineMethod(
                "M",
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot,
                CallingConventions.VarArgs | CallingConventions.HasThis,
                typeof(string),
                []Type{typeof(int32)}
            )
            let gbVarArgsIl = gbVarArgs.GetILGenerator()
            gbVarArgsIl.Emit(OpCodes.Ldstr, "gen-base-varargs")
            gbVarArgsIl.Emit(OpCodes.Ret)
            let createdGenBase = genBase.CreateType()
            let closedGenBase = createdGenBase.MakeGenericType(typeof(int32))
            let closedGbCtor = TypeBuilder.GetConstructor(closedGenBase, gbCtor)
            let closedGbVarArgs = TypeBuilder.GetMethod(closedGenBase, gbVarArgs)

            let genMid = mb.DefineType(
                "VarArgs5174.VarArgsGenericMid",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                closedGenBase
            )
            let gmCtor = genMid.DefineConstructor(MethodAttributes.Family, CallingConventions.Standard, Type.EmptyTypes)
            let gmCtorIl = gmCtor.GetILGenerator()
            gmCtorIl.Emit(OpCodes.Ldarg_0)
            gmCtorIl.Emit(OpCodes.Call, closedGbCtor)
            gmCtorIl.Emit(OpCodes.Ret)
            let gmImpl = genMid.DefineMethod(
                "ImplVarArgs",
                MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.NewSlot,
                CallingConventions.VarArgs | CallingConventions.HasThis,
                typeof(string),
                []Type{typeof(int32)}
            )
            let gmImplIl = gmImpl.GetILGenerator()
            gmImplIl.Emit(OpCodes.Ldstr, "gen-mid-varargs")
            gmImplIl.Emit(OpCodes.Ret)
            genMid.DefineMethodOverride(gmImpl, closedGbVarArgs)
            genMid.CreateType()

            let path = Path.Combine(directory, "VarArgs5174.dll")
            ab.Save(path)
            return path
        }

        private func BuildNoAttributeMethodImplPropagationFixture(directory string) string {
            let coreAssembly = typeof(object).Assembly
            let asmName = AssemblyName("NoAttrProp5174"){Version = Version(1, 0, 0, 0)}
            let ab = PersistedAssemblyBuilder(asmName, coreAssembly)
            let mb = ab.DefineDynamicModule("NoAttrProp5174")
            let objectCtor = typeof(object).GetConstructor(Type.EmptyTypes)!!

            // Root: abstract A().
            let root = mb.DefineType(
                "NoAttrProp5174.NoAttrRoot",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class
            )
            let rootCtor = root.DefineConstructor(MethodAttributes.Family, CallingConventions.Standard, Type.EmptyTypes)
            let rootCtorIl = rootCtor.GetILGenerator()
            rootCtorIl.Emit(OpCodes.Ldarg_0)
            rootCtorIl.Emit(OpCodes.Call, objectCtor)
            rootCtorIl.Emit(OpCodes.Ret)
            let rootA = root.DefineMethod(
                "A",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let createdRoot = root.CreateType()

            // Mid : Root — abstract newslot B() mapped to Root.A via MethodImpl WITHOUT [PreserveBaseOverrides].
            let mid = mb.DefineType(
                "NoAttrProp5174.NoAttrMid",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                createdRoot
            )
            let midCtor = mid.DefineConstructor(MethodAttributes.Family, CallingConventions.Standard, Type.EmptyTypes)
            let midCtorIl = midCtor.GetILGenerator()
            midCtorIl.Emit(OpCodes.Ldarg_0)
            midCtorIl.Emit(OpCodes.Call, rootCtor)
            midCtorIl.Emit(OpCodes.Ret)
            let midB = mid.DefineMethod(
                "B",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            mid.DefineMethodOverride(midB, rootA)
            let createdMid = mid.CreateType()

            // Later : Mid — concrete ordinary reuse-slot override B(), leaving only Pending() abstract.
            let later = mb.DefineType(
                "NoAttrProp5174.NoAttrLater",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                createdMid
            )
            let laterCtor = later.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let laterCtorIl = laterCtor.GetILGenerator()
            laterCtorIl.Emit(OpCodes.Ldarg_0)
            laterCtorIl.Emit(OpCodes.Call, midCtor)
            laterCtorIl.Emit(OpCodes.Ret)
            let laterB = later.DefineMethod(
                "B",
                MethodAttributes.Public | MethodAttributes.Virtual,
                typeof(string),
                Type.EmptyTypes
            )
            let laterBIl = laterB.GetILGenerator()
            laterBIl.Emit(OpCodes.Ldstr, "later-B")
            laterBIl.Emit(OpCodes.Ret)
            later.DefineMethod(
                "Pending",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(int32),
                Type.EmptyTypes
            )
            later.CreateType()

            let caller = mb.DefineType(
                "NoAttrProp5174.NoAttrCaller",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Sealed | TypeAttributes.Class
            )
            let callA = caller.DefineMethod(
                "CallA",
                MethodAttributes.Public | MethodAttributes.Static,
                typeof(string),
                []Type{createdRoot}
            )
            let callAIl = callA.GetILGenerator()
            callAIl.Emit(OpCodes.Ldarg_0)
            callAIl.Emit(OpCodes.Callvirt, rootA)
            callAIl.Emit(OpCodes.Ret)
            let callB = caller.DefineMethod(
                "CallB",
                MethodAttributes.Public | MethodAttributes.Static,
                typeof(string),
                []Type{createdMid}
            )
            let callBIl = callB.GetILGenerator()
            callBIl.Emit(OpCodes.Ldarg_0)
            callBIl.Emit(OpCodes.Callvirt, midB)
            callBIl.Emit(OpCodes.Ret)
            caller.CreateType()

            let path = Path.Combine(directory, "NoAttrProp5174.dll")
            ab.Save(path)
            return path
        }

        private func BuildLastMatchNonGenericDerivedFixture(directory string) string {
            let coreAssembly = typeof(object).Assembly
            let asmName = AssemblyName("LastMatch5174"){Version = Version(1, 0, 0, 0)}
            let ab = PersistedAssemblyBuilder(asmName, coreAssembly)
            let mb = ab.DefineDynamicModule("LastMatch5174")
            let objectCtor = typeof(object).GetConstructor(Type.EmptyTypes)!!

            // Abstract base declaring abstract M(T) BEFORE concrete M(int32).
            let absBase = mb.DefineType(
                "LastMatch5174.LastMatchBase`1",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class
            )
            let absTp = absBase.DefineGenericParameters("T")[0]
            let absBaseCtor = absBase.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let absBaseCtorIl = absBaseCtor.GetILGenerator()
            absBaseCtorIl.Emit(OpCodes.Ldarg_0)
            absBaseCtorIl.Emit(OpCodes.Call, objectCtor)
            absBaseCtorIl.Emit(OpCodes.Ret)
            absBase.DefineMethod(
                "M",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(string),
                []Type{absTp}
            )
            let absBaseInt = absBase.DefineMethod(
                "M",
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot,
                typeof(string),
                []Type{typeof(int32)}
            )
            let absBaseIntIl = absBaseInt.GetILGenerator()
            absBaseIntIl.Emit(OpCodes.Ldstr, "base-int")
            absBaseIntIl.Emit(OpCodes.Ret)
            let createdAbsBase = absBase.CreateType()
            let closedAbsBase = createdAbsBase.MakeGenericType(typeof(int32))
            let closedAbsCtor = TypeBuilder.GetConstructor(closedAbsBase, absBaseCtor)

            // Nongeneric Mid : LastMatchBase<int32> declaring reuse-slot M(int32).
            let mid = mb.DefineType(
                "LastMatch5174.LastMatchMid",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                closedAbsBase
            )
            let midCtor = mid.DefineConstructor(MethodAttributes.Family, CallingConventions.Standard, Type.EmptyTypes)
            let midCtorIl = midCtor.GetILGenerator()
            midCtorIl.Emit(OpCodes.Ldarg_0)
            midCtorIl.Emit(OpCodes.Call, closedAbsCtor)
            midCtorIl.Emit(OpCodes.Ret)
            let midM = mid.DefineMethod(
                "M",
                MethodAttributes.Public | MethodAttributes.Virtual,
                typeof(string),
                []Type{typeof(int32)}
            )
            let midMIl = midM.GetILGenerator()
            midMIl.Emit(OpCodes.Ldstr, "mid-override")
            midMIl.Emit(OpCodes.Ret)
            mid.CreateType()

            // Concrete counterpart for runtime dispatch proof.
            let concBase = mb.DefineType(
                "LastMatch5174.LastMatchConcBase`1",
                TypeAttributes.Public | TypeAttributes.Class
            )
            let concTp = concBase.DefineGenericParameters("T")[0]
            let concBaseCtor = concBase.DefineConstructor(
                MethodAttributes.Public,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let concBaseCtorIl = concBaseCtor.GetILGenerator()
            concBaseCtorIl.Emit(OpCodes.Ldarg_0)
            concBaseCtorIl.Emit(OpCodes.Call, objectCtor)
            concBaseCtorIl.Emit(OpCodes.Ret)
            let concBaseT = concBase.DefineMethod(
                "M",
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot,
                typeof(string),
                []Type{concTp}
            )
            let concBaseTIl = concBaseT.GetILGenerator()
            concBaseTIl.Emit(OpCodes.Ldstr, "base-T")
            concBaseTIl.Emit(OpCodes.Ret)
            let concBaseInt = concBase.DefineMethod(
                "M",
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot,
                typeof(string),
                []Type{typeof(int32)}
            )
            let concBaseIntIl = concBaseInt.GetILGenerator()
            concBaseIntIl.Emit(OpCodes.Ldstr, "base-int")
            concBaseIntIl.Emit(OpCodes.Ret)
            let createdConcBase = concBase.CreateType()
            let closedConcBase = createdConcBase.MakeGenericType(typeof(int32))
            let closedConcCtor = TypeBuilder.GetConstructor(closedConcBase, concBaseCtor)
            let closedConcT = TypeBuilder.GetMethod(closedConcBase, concBaseT)
            let closedConcInt = TypeBuilder.GetMethod(closedConcBase, concBaseInt)

            let concMid = mb.DefineType(
                "LastMatch5174.LastMatchConcMid",
                TypeAttributes.Public | TypeAttributes.Class,
                closedConcBase
            )
            let concMidCtor = concMid.DefineConstructor(
                MethodAttributes.Public,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let concMidCtorIl = concMidCtor.GetILGenerator()
            concMidCtorIl.Emit(OpCodes.Ldarg_0)
            concMidCtorIl.Emit(OpCodes.Call, closedConcCtor)
            concMidCtorIl.Emit(OpCodes.Ret)
            let concMidM = concMid.DefineMethod(
                "M",
                MethodAttributes.Public | MethodAttributes.Virtual,
                typeof(string),
                []Type{typeof(int32)}
            )
            let concMidMIl = concMidM.GetILGenerator()
            concMidMIl.Emit(OpCodes.Ldstr, "mid-override")
            concMidMIl.Emit(OpCodes.Ret)
            concMid.CreateType()

            let caller = mb.DefineType(
                "LastMatch5174.LastMatchCaller",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Sealed | TypeAttributes.Class
            )
            let callT = caller.DefineMethod(
                "CallT",
                MethodAttributes.Public | MethodAttributes.Static,
                typeof(string),
                []Type{closedConcBase}
            )
            let callTIl = callT.GetILGenerator()
            callTIl.Emit(OpCodes.Ldarg_0)
            callTIl.Emit(OpCodes.Ldc_I4_1)
            callTIl.Emit(OpCodes.Callvirt, closedConcT)
            callTIl.Emit(OpCodes.Ret)
            let callInt = caller.DefineMethod(
                "CallInt",
                MethodAttributes.Public | MethodAttributes.Static,
                typeof(string),
                []Type{closedConcBase}
            )
            let callIntIl = callInt.GetILGenerator()
            callIntIl.Emit(OpCodes.Ldarg_0)
            callIntIl.Emit(OpCodes.Ldc_I4_1)
            callIntIl.Emit(OpCodes.Callvirt, closedConcInt)
            callIntIl.Emit(OpCodes.Ret)
            caller.CreateType()

            let path = Path.Combine(directory, "LastMatch5174.dll")
            ab.Save(path)
            return path
        }

        private func BuildInheritedMethodImplTargetFixture(directory string) string {
            let metadata = MetadataBuilder()
            let ilBuilder = BlobBuilder()
            let methodBodies = MethodBodyStreamEncoder(ilBuilder)
            metadata.AddModule(
                0,
                metadata.GetOrAddString("InheritedTarget5174.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                GuidHandle(),
                GuidHandle()
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("InheritedTarget5174"),
                Version(1, 0, 0, 0),
                StringHandle(),
                BlobHandle(),
                cast[AssemblyFlags](0),
                AssemblyHashAlgorithm.None
            )
            let runtime = metadata.AddAssemblyReference(
                metadata.GetOrAddString("System.Runtime"),
                Version(10, 0, 0, 0),
                StringHandle(),
                BlobHandle(),
                cast[AssemblyFlags](0),
                BlobHandle()
            )
            let collections = metadata.AddAssemblyReference(
                metadata.GetOrAddString("System.Collections"),
                Version(10, 0, 0, 0),
                StringHandle(),
                BlobHandle(),
                cast[AssemblyFlags](0),
                BlobHandle()
            )
            let objectRef = metadata.AddTypeReference(
                runtime,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )
            let listRef = metadata.AddTypeReference(
                collections,
                metadata.GetOrAddString("System.Collections.Generic"),
                metadata.GetOrAddString("List`1")
            )

            let voidNoArgsSig = BlobBuilder()
            BlobEncoder(voidNoArgsSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (_ ParametersEncoder) -> { }
            )
            let voidNoArgsBlob = metadata.GetOrAddBlob(voidNoArgsSig)
            let objectCtorRef = metadata.AddMemberReference(objectRef, metadata.GetOrAddString(".ctor"), voidNoArgsBlob)

            let stringNoArgsSig = BlobBuilder()
            BlobEncoder(stringNoArgsSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().String(),
                (_ ParametersEncoder) -> { }
            )
            let stringNoArgsBlob = metadata.GetOrAddBlob(stringNoArgsSig)

            let rootGenMSig = BlobBuilder()
            BlobEncoder(rootGenMSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Type().String(),
                    (p ParametersEncoder) -> p.AddParameter().Type().GenericTypeParameter(0)
                )
            let rootGenMBlob = metadata.GetOrAddBlob(rootGenMSig)

            let midGenMSig = BlobBuilder()
            BlobEncoder(midGenMSig).MethodSignature(isInstanceMethod: true).Parameters(
                1,
                (r ReturnTypeEncoder) -> r.Type().String(),
                func(p ParametersEncoder) {
                    let listInst = p.AddParameter().Type().GenericInstantiation(listRef, 1, isValueType: false)
                    listInst.AddArgument().GenericTypeParameter(0)
                }
            )
            let midGenMBlob = metadata.GetOrAddBlob(midGenMSig)

            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                StringHandle(),
                metadata.GetOrAddString("<Module>"),
                EntityHandle(),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )

            // Non-generic hierarchy: PlainRoot (methods 1..2), PlainMid (3), PlainLeaf (4..5).
            let plainRootDef = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                metadata.GetOrAddString("InheritedTarget5174"),
                metadata.GetOrAddString("PlainRoot"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let plainMidDef = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                metadata.GetOrAddString("InheritedTarget5174"),
                metadata.GetOrAddString("PlainMid"),
                plainRootDef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(3)
            )
            let plainLeafDef = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                metadata.GetOrAddString("InheritedTarget5174"),
                metadata.GetOrAddString("PlainLeaf"),
                plainMidDef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(4)
            )

            // Generic hierarchy: GenRoot`1 (methods 6..7), GenMid`1 : GenRoot`1<List<!0>> (8), GenLeaf`1 : GenMid`1<!0> (9..10).
            let genRootDef = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                metadata.GetOrAddString("InheritedTarget5174"),
                metadata.GetOrAddString("GenRoot`1"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(6)
            )
            metadata.AddGenericParameter(genRootDef, GenericParameterAttributes.None, metadata.GetOrAddString("T"), 0)

            let genRootOfListSig = BlobBuilder()
            let genRootInst = BlobEncoder(genRootOfListSig)
                .TypeSpecificationSignature()
                .GenericInstantiation(genRootDef, 1, isValueType: false)
            let listOfUSig = genRootInst.AddArgument().GenericInstantiation(listRef, 1, isValueType: false)
            listOfUSig.AddArgument().GenericTypeParameter(0)
            let genRootOfListSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(genRootOfListSig))

            let genMidDef = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                metadata.GetOrAddString("InheritedTarget5174"),
                metadata.GetOrAddString("GenMid`1"),
                genRootOfListSpec,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(8)
            )
            metadata.AddGenericParameter(genMidDef, GenericParameterAttributes.None, metadata.GetOrAddString("U"), 0)

            let genMidOfVSig = BlobBuilder()
            let genMidInst = BlobEncoder(genMidOfVSig)
                .TypeSpecificationSignature()
                .GenericInstantiation(genMidDef, 1, isValueType: false)
            genMidInst.AddArgument().GenericTypeParameter(0)
            let genMidOfVSpec = metadata.AddTypeSpecification(metadata.GetOrAddBlob(genMidOfVSig))

            let genLeafDef = metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                metadata.GetOrAddString("InheritedTarget5174"),
                metadata.GetOrAddString("GenLeaf`1"),
                genMidOfVSpec,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(9)
            )
            metadata.AddGenericParameter(genLeafDef, GenericParameterAttributes.None, metadata.GetOrAddString("V"), 0)

            let plainMidTargetRef = metadata.AddMemberReference(
                plainMidDef,
                metadata.GetOrAddString("M"),
                stringNoArgsBlob
            )
            let genRootOfListCtorRef = metadata.AddMemberReference(
                genRootOfListSpec,
                metadata.GetOrAddString(".ctor"),
                voidNoArgsBlob
            )
            let genMidOfVCtorRef = metadata.AddMemberReference(
                genMidOfVSpec,
                metadata.GetOrAddString(".ctor"),
                voidNoArgsBlob
            )
            let genMidTargetRef = metadata.AddMemberReference(genMidOfVSpec, metadata.GetOrAddString("M"), midGenMBlob)

            // Methods 1..2: PlainRoot..ctor, PlainRoot.M
            let plainRootCtorIl = InstructionEncoder(BlobBuilder())
            plainRootCtorIl.LoadArgument(0)
            plainRootCtorIl.Call(objectCtorRef)
            plainRootCtorIl.OpCode(ILOpCode.Ret)
            let plainRootCtorDef = metadata.AddMethodDefinition(
                MethodAttributes.Family | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL,
                metadata.GetOrAddString(".ctor"),
                voidNoArgsBlob,
                methodBodies.AddMethodBody(plainRootCtorIl),
                MetadataTokens.ParameterHandle(1)
            )
            metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("M"),
                stringNoArgsBlob,
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            // Method 3: PlainMid..ctor (inherits PlainRoot.M unchanged)
            let plainMidCtorIl = InstructionEncoder(BlobBuilder())
            plainMidCtorIl.LoadArgument(0)
            plainMidCtorIl.Call(plainRootCtorDef)
            plainMidCtorIl.OpCode(ILOpCode.Ret)
            let plainMidCtorDef = metadata.AddMethodDefinition(
                MethodAttributes.Family | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL,
                metadata.GetOrAddString(".ctor"),
                voidNoArgsBlob,
                methodBodies.AddMethodBody(plainMidCtorIl),
                MetadataTokens.ParameterHandle(1)
            )

            // Methods 4..5: PlainLeaf..ctor, PlainLeaf.Impl (.override PlainMid::M)
            let plainLeafCtorIl = InstructionEncoder(BlobBuilder())
            plainLeafCtorIl.LoadArgument(0)
            plainLeafCtorIl.Call(plainMidCtorDef)
            plainLeafCtorIl.OpCode(ILOpCode.Ret)
            metadata.AddMethodDefinition(
                MethodAttributes.Family | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL,
                metadata.GetOrAddString(".ctor"),
                voidNoArgsBlob,
                methodBodies.AddMethodBody(plainLeafCtorIl),
                MetadataTokens.ParameterHandle(1)
            )
            let plainImplIl = InstructionEncoder(BlobBuilder())
            plainImplIl.LoadString(metadata.GetOrAddUserString("plain-via-mid"))
            plainImplIl.OpCode(ILOpCode.Ret)
            let plainImplDef = metadata.AddMethodDefinition(
                MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("Impl"),
                stringNoArgsBlob,
                methodBodies.AddMethodBody(plainImplIl),
                MetadataTokens.ParameterHandle(1)
            )
            metadata.AddMethodImplementation(plainLeafDef, plainImplDef, plainMidTargetRef)

            // Methods 6..7: GenRoot`1..ctor, GenRoot`1.M(T)
            let genRootCtorIl = InstructionEncoder(BlobBuilder())
            genRootCtorIl.LoadArgument(0)
            genRootCtorIl.Call(objectCtorRef)
            genRootCtorIl.OpCode(ILOpCode.Ret)
            metadata.AddMethodDefinition(
                MethodAttributes.Family | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL,
                metadata.GetOrAddString(".ctor"),
                voidNoArgsBlob,
                methodBodies.AddMethodBody(genRootCtorIl),
                MetadataTokens.ParameterHandle(1)
            )
            metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("M"),
                rootGenMBlob,
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            // Method 8: GenMid`1..ctor (inherits GenRoot`1<List<U>>.M unchanged)
            let genMidCtorIl = InstructionEncoder(BlobBuilder())
            genMidCtorIl.LoadArgument(0)
            genMidCtorIl.Call(genRootOfListCtorRef)
            genMidCtorIl.OpCode(ILOpCode.Ret)
            metadata.AddMethodDefinition(
                MethodAttributes.Family | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL,
                metadata.GetOrAddString(".ctor"),
                voidNoArgsBlob,
                methodBodies.AddMethodBody(genMidCtorIl),
                MetadataTokens.ParameterHandle(1)
            )

            // Methods 9..10: GenLeaf`1..ctor, GenLeaf`1.Impl(List<V>) (.override GenMid`1<V>::M(List<!0>))
            let genLeafCtorIl = InstructionEncoder(BlobBuilder())
            genLeafCtorIl.LoadArgument(0)
            genLeafCtorIl.Call(genMidOfVCtorRef)
            genLeafCtorIl.OpCode(ILOpCode.Ret)
            metadata.AddMethodDefinition(
                MethodAttributes.Family | MethodAttributes.SpecialName | MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL,
                metadata.GetOrAddString(".ctor"),
                voidNoArgsBlob,
                methodBodies.AddMethodBody(genLeafCtorIl),
                MetadataTokens.ParameterHandle(1)
            )
            let genImplIl = InstructionEncoder(BlobBuilder())
            genImplIl.LoadString(metadata.GetOrAddUserString("gen-via-mid"))
            genImplIl.OpCode(ILOpCode.Ret)
            let genImplDef = metadata.AddMethodDefinition(
                MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("Impl"),
                midGenMBlob,
                methodBodies.AddMethodBody(genImplIl),
                MetadataTokens.ParameterHandle(1)
            )
            metadata.AddMethodImplementation(genLeafDef, genImplDef, genMidTargetRef)

            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                ilBuilder
            )
            let peBlob = BlobBuilder()
            peBuilder.Serialize(peBlob)
            let path = Path.Combine(directory, "InheritedTarget5174.dll")
            File.WriteAllBytes(path, peBlob.ToArray())
            return path
        }

        private func BuildPrivateVirtualNewSlotFixture(directory string) string {
            let coreAssembly = typeof(object).Assembly
            let asmName = AssemblyName("PrivateVirtual5174"){Version = Version(1, 0, 0, 0)}
            let ab = PersistedAssemblyBuilder(asmName, coreAssembly)
            let mb = ab.DefineDynamicModule("PrivateVirtual5174")
            let objectCtor = typeof(object).GetConstructor(Type.EmptyTypes)!!

            // Abstract hierarchy: AbsRoot.M (abstract), AbsMid.M (private virtual newslot, no CheckAccessOnOverride),
            // AbsLeaf.M (public virtual reuse-slot).
            let absRoot = mb.DefineType(
                "PrivateVirtual5174.AbsRoot",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class
            )
            let absRootCtor = absRoot.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let absRootCtorIl = absRootCtor.GetILGenerator()
            absRootCtorIl.Emit(OpCodes.Ldarg_0)
            absRootCtorIl.Emit(OpCodes.Call, objectCtor)
            absRootCtorIl.Emit(OpCodes.Ret)
            absRoot.DefineMethod(
                "M",
                MethodAttributes.Public |
                    MethodAttributes.Abstract |
                    MethodAttributes.Virtual |
                    MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let createdAbsRoot = absRoot.CreateType()

            let absMid = mb.DefineType(
                "PrivateVirtual5174.AbsMid",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                createdAbsRoot
            )
            let absMidCtor = absMid.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let absMidCtorIl = absMidCtor.GetILGenerator()
            absMidCtorIl.Emit(OpCodes.Ldarg_0)
            absMidCtorIl.Emit(OpCodes.Call, absRootCtor)
            absMidCtorIl.Emit(OpCodes.Ret)
            let absMidM = absMid.DefineMethod(
                "M",
                MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let absMidMIl = absMidM.GetILGenerator()
            absMidMIl.Emit(OpCodes.Ldstr, "mid-private")
            absMidMIl.Emit(OpCodes.Ret)
            let createdAbsMid = absMid.CreateType()

            let absLeaf = mb.DefineType(
                "PrivateVirtual5174.AbsLeaf",
                TypeAttributes.Public | TypeAttributes.Abstract | TypeAttributes.Class,
                createdAbsMid
            )
            let absLeafCtor = absLeaf.DefineConstructor(
                MethodAttributes.Family,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let absLeafCtorIl = absLeafCtor.GetILGenerator()
            absLeafCtorIl.Emit(OpCodes.Ldarg_0)
            absLeafCtorIl.Emit(OpCodes.Call, absMidCtor)
            absLeafCtorIl.Emit(OpCodes.Ret)
            let absLeafM = absLeaf.DefineMethod(
                "M",
                MethodAttributes.Public | MethodAttributes.Virtual,
                typeof(string),
                Type.EmptyTypes
            )
            let absLeafMIl = absLeafM.GetILGenerator()
            absLeafMIl.Emit(OpCodes.Ldstr, "leaf-reuse")
            absLeafMIl.Emit(OpCodes.Ret)
            absLeaf.CreateType()

            // Concrete counterpart for CoreCLR runtime dispatch proof.
            let concRoot = mb.DefineType("PrivateVirtual5174.ConcRoot", TypeAttributes.Public | TypeAttributes.Class)
            let concRootCtor = concRoot.DefineConstructor(
                MethodAttributes.Public,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let concRootCtorIl = concRootCtor.GetILGenerator()
            concRootCtorIl.Emit(OpCodes.Ldarg_0)
            concRootCtorIl.Emit(OpCodes.Call, objectCtor)
            concRootCtorIl.Emit(OpCodes.Ret)
            let concRootM = concRoot.DefineMethod(
                "M",
                MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let concRootMIl = concRootM.GetILGenerator()
            concRootMIl.Emit(OpCodes.Ldstr, "root-public")
            concRootMIl.Emit(OpCodes.Ret)
            let createdConcRoot = concRoot.CreateType()

            let concMid = mb.DefineType(
                "PrivateVirtual5174.ConcMid",
                TypeAttributes.Public | TypeAttributes.Class,
                createdConcRoot
            )
            let concMidCtor = concMid.DefineConstructor(
                MethodAttributes.Public,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let concMidCtorIl = concMidCtor.GetILGenerator()
            concMidCtorIl.Emit(OpCodes.Ldarg_0)
            concMidCtorIl.Emit(OpCodes.Call, concRootCtor)
            concMidCtorIl.Emit(OpCodes.Ret)
            let concMidM = concMid.DefineMethod(
                "M",
                MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.NewSlot,
                typeof(string),
                Type.EmptyTypes
            )
            let concMidMIl = concMidM.GetILGenerator()
            concMidMIl.Emit(OpCodes.Ldstr, "mid-private")
            concMidMIl.Emit(OpCodes.Ret)
            let callMid = concMid.DefineMethod(
                "CallMid",
                MethodAttributes.Public | MethodAttributes.Static,
                typeof(string),
                []Type{concMid}
            )
            let callMidIl = callMid.GetILGenerator()
            callMidIl.Emit(OpCodes.Ldarg_0)
            callMidIl.Emit(OpCodes.Callvirt, concMidM)
            callMidIl.Emit(OpCodes.Ret)
            let createdConcMid = concMid.CreateType()

            let concLeaf = mb.DefineType(
                "PrivateVirtual5174.ConcLeaf",
                TypeAttributes.Public | TypeAttributes.Class,
                createdConcMid
            )
            let concLeafCtor = concLeaf.DefineConstructor(
                MethodAttributes.Public,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let concLeafCtorIl = concLeafCtor.GetILGenerator()
            concLeafCtorIl.Emit(OpCodes.Ldarg_0)
            concLeafCtorIl.Emit(OpCodes.Call, concMidCtor)
            concLeafCtorIl.Emit(OpCodes.Ret)
            let concLeafM = concLeaf.DefineMethod(
                "M",
                MethodAttributes.Public | MethodAttributes.Virtual,
                typeof(string),
                Type.EmptyTypes
            )
            let concLeafMIl = concLeafM.GetILGenerator()
            concLeafMIl.Emit(OpCodes.Ldstr, "leaf-reuse")
            concLeafMIl.Emit(OpCodes.Ret)
            concLeaf.CreateType()

            let path = Path.Combine(directory, "PrivateVirtual5174.dll")
            ab.Save(path)
            return path
        }

        private func BuildDeepOverrideChainFixture(directory string, overrideCount int32) string {
            let coreAssembly = typeof(object).Assembly
            let asmName = AssemblyName("DeepSlots5174"){Version = Version(1, 0, 0, 0)}
            let ab = PersistedAssemblyBuilder(asmName, coreAssembly)
            let mb = ab.DefineDynamicModule("DeepSlots5174")
            let objectCtor = typeof(object).GetConstructor(Type.EmptyTypes)!!

            var parentType Type = typeof(object)
            var parentCtor ConstructorInfo = objectCtor
            for var i = 0; i <= overrideCount; i++ {
                let tb = mb.DefineType("DeepSlots5174.C$i", TypeAttributes.Public | TypeAttributes.Class, parentType)
                let ctor = tb.DefineConstructor(MethodAttributes.Public, CallingConventions.Standard, Type.EmptyTypes)
                let ctorIl = ctor.GetILGenerator()
                ctorIl.Emit(OpCodes.Ldarg_0)
                ctorIl.Emit(OpCodes.Call, parentCtor)
                ctorIl.Emit(OpCodes.Ret)
                let attrs = if i == 0 {
                    MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot
                } else {
                    MethodAttributes.Public | MethodAttributes.Virtual
                }
                let method = tb.DefineMethod("M", attrs, typeof(string), Type.EmptyTypes)
                let il = method.GetILGenerator()
                il.Emit(OpCodes.Ldstr, "c$i")
                il.Emit(OpCodes.Ret)
                parentType = tb.CreateType()
                parentCtor = ctor
            }

            let path = Path.Combine(directory, "DeepSlots5174.dll")
            ab.Save(path)
            return path
        }

        private func RuntimeReferences() []string {
            let tpa = AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string ?? string.Empty
            let runtimeDir = Path.GetDirectoryName(typeof(object).Assembly.Location)!!
            let paths = tpa
                .Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
                .Where(
                    (path string) -> string.Equals(
                        Path.GetDirectoryName(path),
                        runtimeDir,
                        StringComparison.OrdinalIgnoreCase
                    )
                )
                .OrderBy((path string) -> path, StringComparer.Ordinal)
                .ToArray()
            Assert.NotEmpty(paths)
            return paths
        }

        private func CompileSource(directory string, fileName string, sourceText string, references []string)(
            ExitCode int32,
            Output string,
            AssemblyPath string
        ) {
            let source = Path.Combine(directory, fileName)
            let assembly = Path.Combine(directory, Guid.NewGuid().ToString("N") + ".dll")
            File.WriteAllText(source, sourceText)
            let arguments = List[string]{"/target:library", "/targetframework:net10.0", "/out:" + assembly}
            arguments.AddRange(references.Select((path string) -> "/reference:" + path))
            arguments.Add(source)
            using let stdout = StringWriter()
            using let stderr = StringWriter()
            let previousOut = Console.Out
            let previousError = Console.Error
            var exitCode int32
            Console.SetOut(stdout)
            Console.SetError(stderr)
            try {
                exitCode = Program.Main(arguments.ToArray())
            } finally {
                Console.SetOut(previousOut)
                Console.SetError(previousError)
            }
            return (exitCode, stdout.ToString() + stderr.ToString(), assembly)
        }

        private func InvokeStaticString(
            assemblyPath string,
            typeName string,
            methodName string,
            dependencyPaths []string
        ) string {
            let alc = Issue5174FixtureLoadContext(dependencyPaths)
            try {
                let assembly = alc.LoadFromAssemblyPath(assemblyPath)
                let type = assembly.GetType(typeName, true)!!
                let method = type.GetMethod(methodName, BindingFlags.Public | BindingFlags.Static)!!
                return cast[string](method.Invoke(nil, nil)!!)
            } finally {
                alc.Unload()
            }
        }

        private func CountFirstChanceExceptions(probe Action) List[string] {
            let thrown = List[string]()
            let thread = Environment.CurrentManagedThreadId
            let handler = func(sender object?, args FirstChanceExceptionEventArgs) {
                if Environment.CurrentManagedThreadId == thread {
                    thrown.Add(args.Exception.GetType().Name)
                }
            }
            AppDomain.CurrentDomain.FirstChanceException += handler
            try {
                probe()
            } finally {
                AppDomain.CurrentDomain.FirstChanceException -= handler
            }
            return thrown
        }
    }
}

private class Issue5174FixtureLoadContext : AssemblyLoadContext {
    private let dependencyMap Dictionary[string, string]

    init(dependencyPaths []string) : base(true) {
        dependencyMap = Dictionary[string, string](StringComparer.OrdinalIgnoreCase)
        for path in dependencyPaths {
            dependencyMap[Path.GetFileNameWithoutExtension(path)] = path
        }
    }

    protected override func Load(assemblyName AssemblyName) Assembly? {
        if assemblyName.Name is {} name && dependencyMap.TryGetValue(name, out var path) {
            return LoadFromAssemblyPath(path)
        }
        return nil
    }
}
