// <copyright file="Issue1030InterfaceStaticMembersEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Diagnostics
import System.IO
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import Xunit

/// ADR-0089 / issue #1030 — interface static *state* and default-bodied
/// static-virtual interface *properties* (follow-up to #1019). Validates the
/// CLR emit shape end-to-end:
/// - interface `var`/`let` fields emit `Static` FieldDef rows on the interface TypeDef; `const` fields
/// emit `Static | Literal | HasDefault` rows with a `Constant` row;
/// - field initializers run in a synthesized interface `.cctor`;
/// - a default-bodied static-virtual interface property getter is emitted as `Static | Virtual`
/// (non-abstract) with a real IL body.
/// Runtime execution and IL verification are covered.
open class Issue1030InterfaceStaticMembersEmitTests {
    @Fact
    func InterfaceStaticState_EmitsStaticAndLiteralFieldDefs() {
        let source = `package Probe
import System

interface ICounter {
    shared {
        var Count int32
        let Label string = "c"
        const Max int32 = 100
    }
}`
        let dllPath = CompileLibrary(source)
        try {
            using let stream = File.OpenRead(dllPath)
            using let peReader = PEReader(stream)
            let reader = peReader.GetMetadataReader()
            var sawCount = false
            var sawLabel = false
            var sawMax = false
            for typeHandle in reader.TypeDefinitions {
                let td = reader.GetTypeDefinition(typeHandle)
                if !reader.StringComparer.Equals(td.Name, "ICounter") {
                    continue
                }
                for fh in td.GetFields() {
                    let fd = reader.GetFieldDefinition(fh)
                    let name = reader.GetString(fd.Name)
                    let attrs = fd.Attributes
                    if name == "Count" {
                        sawCount = (attrs & FieldAttributes.Static) != 0 && (attrs & FieldAttributes.Literal) == 0
                    }
                    if name == "Label" {
                        sawLabel = (attrs & FieldAttributes.Static) != 0
                    }
                    if name == "Max" {
                        sawMax = (attrs & FieldAttributes.Static) != 0 &&
                            (attrs & FieldAttributes.Literal) != 0 &&
                            (attrs & FieldAttributes.HasDefault) != 0
                    }
                }
            }
            Assert.True(sawCount, "ICounter.Count must be a non-literal Static FieldDef")
            Assert.True(sawLabel, "ICounter.Label must be a Static FieldDef")
            Assert.True(sawMax, "ICounter.Max must be a Static|Literal|HasDefault FieldDef")
        } finally {
            TryCleanup(dllPath)
        }
    }

    @Fact
    func EndToEnd_InterfaceStaticState_ReadWriteAndInitializers_Runs() {
        let source = `package Probe
import System

interface ICounter {
    shared {
        var Count int32 = 10
        let Label string = "counter"
        const Max int32 = 100
    }
}

func Main() {
    Console.WriteLine(ICounter.Count)
    Console.WriteLine(ICounter.Label)
    Console.WriteLine(ICounter.Max)
    ICounter.Count = ICounter.Count + 5
    Console.WriteLine(ICounter.Count)
}`
        let output = CompileAndRun(source)
        Assert.Equal(
            "10${Environment.NewLine}counter${Environment.NewLine}100${Environment.NewLine}15${Environment.NewLine}",
            output
        )
    }

    @Fact
    func EndToEnd_InterfaceStaticState_SharedAcrossConstraintDispatch_Runs() {
        // Default-bodied static methods on the interface mutate/read the
        // interface's static field by bare name; a generic consumer dispatches
        // through the constraint. The state is shared on the interface.
        let source = `package Probe
import System

sealed interface ICounter {
    shared {
        var Count int32 = 0
        func Bump() {
            Count = Count + 1
        }
        func Get() int32 {
            return Count
        }
    }
}

struct C : ICounter {
}

func Run[T ICounter](witness T) int32 {
    T.Bump()
    T.Bump()
    T.Bump()
    return T.Get()
}

func Main() {
    Console.WriteLine(Run(C{}))
    Console.WriteLine(ICounter.Count)
}`
        let output = CompileAndRun(source, ignoredErrorScope: "<Program>\\.Run$$")
        Assert.Equal("3${Environment.NewLine}3${Environment.NewLine}", output)
    }

    @Fact
    func DefaultBodiedStaticProperty_GetterIsStaticVirtualNonAbstractWithBody() {
        let source = `package Probe
import System

sealed interface IData {
    shared {
        prop Name string { get { return "default" } }
    }
}`
        let dllPath = CompileLibrary(source)
        try {
            using let stream = File.OpenRead(dllPath)
            using let peReader = PEReader(stream)
            let reader = peReader.GetMetadataReader()
            var getterHandle MethodDefinitionHandle? = nil
            for typeHandle in reader.TypeDefinitions {
                let td = reader.GetTypeDefinition(typeHandle)
                if !reader.StringComparer.Equals(td.Name, "IData") {
                    continue
                }
                for mh in td.GetMethods() {
                    let md = reader.GetMethodDefinition(mh)
                    if reader.StringComparer.Equals(md.Name, "get_Name") {
                        getterHandle = mh
                    }
                }
                Assert.NotEmpty(td.GetProperties())
            }
            Assert.True((getterHandle != nil), "expected to find get_Name on IData")
            let getter = reader.GetMethodDefinition(getterHandle!!)
            let attrs = getter.Attributes
            Assert.True((attrs & MethodAttributes.Static) != 0, "default static property getter must be static")
            Assert.True((attrs & MethodAttributes.Virtual) != 0, "default static property getter must be virtual")
            Assert.True((attrs & MethodAttributes.Abstract) == 0, "default slot must NOT carry Abstract")
            Assert.True((attrs & MethodAttributes.SpecialName) != 0, "accessor must be SpecialName")
            Assert.NotEqual(0, getter.RelativeVirtualAddress)
        } finally {
            TryCleanup(dllPath)
        }
    }

    @Fact
    func EndToEnd_DefaultBodiedStaticProperty_DefaultAndOverride_Runs() {
        // The implementer that omits the property uses the interface default;
        // the implementer that provides one overrides it.
        let source = `package Probe
import System

sealed interface IData {
    shared {
        prop Name string { get { return "default-name" } }
    }
}

struct Apple : IData {
}

struct Banana : IData {
    shared {
        prop Name string { get { return "banana" } }
    }
}

func Describe[T IData](witness T) string {
    return T.Name
}

func Main() {
    Console.WriteLine(Describe(Apple{}))
    Console.WriteLine(Describe(Banana{}))
}`
        let output = CompileAndRun(source, ignoredErrorScope: "<Program>\\.Describe$$")
        Assert.Equal("default-name${Environment.NewLine}banana${Environment.NewLine}", output)
    }

    @Fact
    func GenericInterfaceStaticState_EmitsStaticAndLiteralFieldDefs() {
        // Issue #1030 (deferred work): a *generic* interface may own static
        // state. The FieldDef rows live on the generic interface TypeDef just
        // like the non-generic case.
        let source = `package Probe
import System

interface IBox[T] {
    shared {
        var Count int32
        const Max int32 = 7
    }
}`
        let dllPath = CompileLibrary(source)
        try {
            using let stream = File.OpenRead(dllPath)
            using let peReader = PEReader(stream)
            let reader = peReader.GetMetadataReader()
            var sawCount = false
            var sawMax = false
            for typeHandle in reader.TypeDefinitions {
                let td = reader.GetTypeDefinition(typeHandle)
                if !reader.StringComparer.Equals(td.Name, "IBox`1") {
                    continue
                }
                for fh in td.GetFields() {
                    let fd = reader.GetFieldDefinition(fh)
                    let name = reader.GetString(fd.Name)
                    let attrs = fd.Attributes
                    if name == "Count" {
                        sawCount = (attrs & FieldAttributes.Static) != 0 && (attrs & FieldAttributes.Literal) == 0
                    }
                    if name == "Max" {
                        sawMax = (attrs & FieldAttributes.Static) != 0 && (attrs & FieldAttributes.Literal) != 0
                    }
                }
            }
            Assert.True(sawCount, "expected a Static (non-literal) Count FieldDef on IBox`1")
            Assert.True(sawMax, "expected a Static | Literal Max FieldDef on IBox`1")
        } finally {
            TryCleanup(dllPath)
        }
    }

    @Fact
    func EndToEnd_GenericInterfaceStaticState_IndependentStoragePerConstruction_Runs() {
        // CLR semantics: a generic type owns one set of static fields per closed
        // construction, so IBox[int32] and IBox[string] have independent storage.
        let source = `package Probe
import System

interface IBox[T] {
    shared {
        var Count int32 = 10
        let Label string = "box"
        const Max int32 = 99
    }
}

func Main() {
    Console.WriteLine(IBox[int32].Count)
    Console.WriteLine(IBox[int32].Label)
    Console.WriteLine(IBox[int32].Max)
    IBox[int32].Count = IBox[int32].Count + 5
    IBox[string].Count = IBox[string].Count + 100
    Console.WriteLine(IBox[int32].Count)
    Console.WriteLine(IBox[string].Count)
}`
        let output = CompileAndRun(source)
        Assert.Equal(
            "10${Environment.NewLine}box${Environment.NewLine}99${Environment.NewLine}15${Environment.NewLine}110${Environment.NewLine}",
            output
        )
    }

    @Fact
    func EndToEnd_GenericInterfaceStaticState_CompoundAssignment_Runs() {
        // Issue #1030 (deferred work): compound assignment on a generic
        // interface static field, per construction.
        let source = `package Probe
import System

interface IBox[T] {
    shared {
        var Count int32 = 0
    }
}

func Main() {
    IBox[int32].Count += 7
    IBox[int32].Count -= 2
    IBox[string].Count += 1
    Console.WriteLine(IBox[int32].Count)
    Console.WriteLine(IBox[string].Count)
}`
        let output = CompileAndRun(source)
        Assert.Equal("5${Environment.NewLine}1${Environment.NewLine}", output)
    }

    @Fact
    func EndToEnd_InterfaceStaticField_CompoundAssignment_Runs() {
        // Issue #1030 (deferred work): compound assignment (`+=` / `-=`) on a
        // non-generic interface static field.
        let source = `package Probe
import System

interface ICounter {
    shared {
        var Count int32 = 10
    }
}

func Main() {
    ICounter.Count += 5
    ICounter.Count -= 2
    Console.WriteLine(ICounter.Count)
}`
        let output = CompileAndRun(source)
        Assert.Equal("13${Environment.NewLine}", output)
    }

    @Fact
    func NominalInterfaceStaticStructInitializer_LibraryAndExecutable_EmitsAndRuns() {
        const librarySource = `public struct Payload { public var Number int32 }
public interface State {
    shared { public var Saved Payload = Payload{Number: 17} }
}`
        let dllPath = CompileLibrary(librarySource)
        TryCleanup(dllPath)

        const executableSource = `package Probe
import System

public struct Payload {
    public var Number int32
    public var Label string
}
public interface State {
    shared {
        public var Saved Payload = Payload{Number: 17, Label: "ready"}
    }
}

func Main() {
    Console.WriteLine("${State.Saved.Number}:${State.Saved.Label}")
}`
        let output = CompileAndRun(executableSource)
        Assert.Equal("17:ready${Environment.NewLine}", output)
    }

    shared {
        private func CompileLibrary(source string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_1030_lib_").FullName
            let srcPath = Path.Combine(tempDir, "test.gs")
            let outPath = Path.Combine(tempDir, "test.dll")
            File.WriteAllText(srcPath, source)
            let args = []string{"/out:" + outPath, "/target:library", "/targetframework:net10.0", srcPath}
            using let stdoutWriter = StringWriter()
            using let stderrWriter = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(stdoutWriter)
            Console.SetError(stderrWriter)
            var compileExit int32
            try {
                compileExit = Program.Main(args)
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            Assert.True(compileExit == 0, (`gsc failed:
stdout:
` + "$stdoutWriter" + `
stderr:
` + "$stderrWriter"))
            IlVerifier.Verify(outPath)
            return outPath
        }

        private func CompileAndRun(source string, ignoredErrorScope string? = nil) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_1030_exe_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let dllPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                let args = []string{"/out:" + dllPath, "/target:exe", "/targetframework:net10.0", srcPath}
                using let stdoutWriter = StringWriter()
                using let stderrWriter = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(stdoutWriter)
                Console.SetError(stderrWriter)
                var compileExit int32
                try {
                    compileExit = Program.Main(args)
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                Assert.True(compileExit == 0, (`gsc failed:
stdout:
` + "$stdoutWriter" + `
stderr:
` + "$stderrWriter"))
                IlVerifier.Verify(
                    dllPath,
                    ignoredErrorCodes: if ignoredErrorScope == nil {
                        default([]?string)
                    } else {
                        IlVerifier.KnownIssues.StaticVirtualInterface
                    },
                    ignoredErrorScope: ignoredErrorScope
                )
                let rtConfig = Path.ChangeExtension(dllPath, ".runtimeconfig.json")
                if !File.Exists(rtConfig) {
                    File.WriteAllText(rtConfig, `{
  "runtimeOptions": {
    "tfm": "net10.0",
    "framework": { "name": "Microsoft.NETCore.App", "version": "10.0.0" }
  }
}`)
                }
                let psi = ProcessStartInfo("dotnet"){
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false,
                    WorkingDirectory = tempDir
                }
                psi.ArgumentList.Add("exec")
                psi.ArgumentList.Add("--runtimeconfig")
                psi.ArgumentList.Add(rtConfig)
                psi.ArgumentList.Add(dllPath)
                using let proc = Process.Start(psi) ?? throw InvalidOperationException("Failed to start dotnet exec")
                let stdout = proc.StandardOutput.ReadToEnd()
                let stderr = proc.StandardError.ReadToEnd()
                Assert.True(proc.WaitForExit(30_000), "dotnet exec timed out")
                Assert.True(proc.ExitCode == 0, (`exited ` + "${proc.ExitCode}" + `
stdout:
` + "$stdout" + `
stderr:
` + "$stderr"))
                return stdout.ReplaceLineEndings(Environment.NewLine)
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }

        private func TryCleanup(dllPath string) {
            try {
                let dir string? = Path.GetDirectoryName(dllPath)
                if dir != nil && Directory.Exists(dir) {
                    Directory.Delete(dir, recursive: true)
                }
            } catch {
                /* The test result does not depend on removing the fixture files. */
            }
        }
    }
}
