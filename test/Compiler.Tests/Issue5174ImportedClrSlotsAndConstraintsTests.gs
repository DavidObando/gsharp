// <copyright file="Issue5174ImportedClrSlotsAndConstraintsTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Compiler
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.Tests
import Microsoft.CodeAnalysis
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Emit
import System.Runtime.ExceptionServices
import System.Runtime.Loader
import Xunit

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
        } catch (IOException) { } catch (UnauthorizedAccessException) { }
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
            func () {
                overrideSame = ExpressionBinder.SameClrMethodSlot(objectToString, intToString)
                covariantSame = ExpressionBinder.SameClrMethodSlot(covRootBuild, covMidBuild)
                genericSame = ExpressionBinder.SameClrMethodSlot(genRootEcho, genMidEcho)
                newSlotSame = ExpressionBinder.SameClrMethodSlot(hideRootName, hideMidName)
                distinctSame = ExpressionBinder.SameClrMethodSlot(objectToString, objectHash)
            }
        )
        Assert.Empty(thrown)
        Assert.True(overrideSame)
        Assert.True(covariantSame)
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
        let iBoxIntTag = openIBox.MakeGenericType(core.GetType("System.Int32", true)!!).GetMethod(
            "Tag",
            Type.EmptyTypes
        )!!
        let iBoxStrTag = openIBox.MakeGenericType(core.GetType("System.String", true)!!).GetMethod(
            "Tag",
            Type.EmptyTypes
        )!!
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
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual | MethodAttributes.NewSlot,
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

        private func RuntimeReferences()[]string {
            let directory = Path.GetDirectoryName(typeof(object).Assembly.Location)!!
            let paths = Directory
                .GetFiles(directory, "*.dll")
                .OrderBy((path string) -> path, StringComparer.Ordinal)
                .ToArray()
            Assert.NotEmpty(paths)
            return paths
        }

        private func CompileSource(directory string, fileName string, sourceText string, references[]string)(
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
            dependencyPaths[]string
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
            let handler = func (sender object?, args FirstChanceExceptionEventArgs) {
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

    init(dependencyPaths[]string) : base(true) {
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
