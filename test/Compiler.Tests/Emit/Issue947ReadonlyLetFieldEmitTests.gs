// <copyright file="Issue947ReadonlyLetFieldEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection
import System.Runtime.Loader
import Xunit

/// Issue #947 regression tests for read-only (`let`) fields gaining C#
/// `readonly`-field semantics: a `let` field is assignable exactly
/// during construction — by its declaration initializer and/or inside the
/// declaring type's constructor (`init(...)`) — and immutable everywhere
/// else. The cases exercised end-to-end are:
/// - a `let` field with no initializer assigned inside the constructor and read back at runtime (bare
/// `x = v` form);
/// - the same through the qualified `this.x = v` form;
/// - a `let` field with an initializer that is overwritten in the constructor (multiple ctor writes are
/// allowed, like C#);
/// - assigning a `let` field from a non-constructor method is a compile error (`GS0127`);
/// - assigning a `let` field on a different instance is a compile error (`GS0127`);
/// - the emitted field carries the CLR `initonly` flag — the metadata encoding of a C# `readonly`
/// field.
/// The run tests compile a hermetic program with `gsc` in-process, IL
/// verify the produced assembly, and execute it with `dotnet exec`.
open class Issue947ReadonlyLetFieldEmitTests {
    @Fact
    func LetField_AssignedInConstructor_NoInitializer_RoundTrips() {
        let source = `package P
import System

class Point {
    let x int32
    let y int32
    init(a int32, b int32) {
        x = a
        y = b
    }
    func Sum() int32 {
        return x + y
    }
}

let p = Point(3, 4)
Console.WriteLine(p.Sum())`
        Assert.Equal("7${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func LetField_AssignedViaThisInConstructor_RoundTrips() {
        let source = `package P
import System

class Person {
    let name string
    let age int32
    init(n string) {
        this.name = n
        this.age = 30
    }
}

let a = Person("ctor")
Console.WriteLine(a.name)
Console.WriteLine(a.age)`
        Assert.Equal("ctor${Environment.NewLine}30${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func LetField_WithInitializer_OverwrittenInConstructor_RoundTrips() {
        // C# permits any number of writes to a readonly field within the
        // constructor; the declaration initializer plus a ctor overwrite is
        // allowed and the last write wins.
        let source = `package P
import System

class Config {
    let value int32 = 10
    init(v int32) {
        value = v
    }
    func Get() int32 {
        return value
    }
}

let c = Config(42)
Console.WriteLine(c.Get())`
        Assert.Equal("42${Environment.NewLine}", CompileAndRun(source))
    }

    @Fact
    func AssigningLetField_FromNormalMethod_IsCompileError() {
        // Negative test: writing a `let` field outside the constructor remains
        // a GS0127 ("read-only") error.
        let source = `package P

class C {
    let x int32
    init() {
        x = 1
    }
    func Bad() {
        x = 2
    }
}`
        let diagnostics = Emit(source)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0127")
    }

    @Fact
    func AssigningLetField_OnAnotherInstance_IsCompileError() {
        // Negative test: writing a `let` field on a *different* instance (not
        // `this`) is rejected even though the assignment textually appears in a
        // method of the declaring type.
        let source = `package P

class C {
    let x int32
    init(v int32) {
        x = v
    }
    func Copy(other C) {
        other.x = 99
    }
}`
        let diagnostics = Emit(source)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0127")
    }

    @Fact
    func EmittedLetField_IsInitOnly() {
        let source = `package P
import System

class Point {
    let x int32
    var y int32
    init(a int32, b int32) {
        x = a
        y = b
    }
}

let p = Point(1, 2)
Console.WriteLine(p.x)`
        let tempDir = Directory.CreateTempSubdirectory("gs_issue947_initonly_").FullName
        try {
            let outPath = Path.Combine(tempDir, "test.dll")
            let (exit, output) = Compile(source, outPath, tempDir)
            Assert.True(exit == 0, "gsc failed: $output")
            let alc = AssemblyLoadContext("issue947-initonly", isCollectible: true)
            try {
                let asm = alc.LoadFromStream(MemoryStream(File.ReadAllBytes(outPath)))
                let pointType = asm.GetTypes().FirstOrDefault((t Type) -> t.Name == "Point") ??
                    throw InvalidOperationException("Point type not found")
                let letField = pointType.GetField(
                    "x",
                    BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance
                ) ??
                    throw InvalidOperationException("field 'x' not found")
                Assert.True(letField.IsInitOnly, "the `let` field must be emitted as initonly")
                let varField = pointType.GetField(
                    "y",
                    BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance
                ) ??
                    throw InvalidOperationException("field 'y' not found")
                Assert.False(varField.IsInitOnly, "the `var` field must not be initonly")
            } finally {
                alc.Unload()
            }
        } finally {
            TryDeleteDirectory(tempDir)
        }
    }

    @Fact
    func SharedLetField_AssignedInOwnSharedInit_RunsOnceAndVerifies() {
        // Issue #6319: assigning an owning type's static `let` field directly inside
        // `shared { init { ... } }` (bare, own-qualified, compound, null-coalescing,
        // multi-assignment, struct-member write, shared class, partial class, struct,
        // generic open self-construction, and nested generic) must compile, strictly
        // verify, execute `.cctor` side effects once, and retain CLR `InitOnly`.
        let source = `package P
import System

struct Pair {
    var X int32
    func Bump() int32 {
        X = X + 1
        return X
    }
}

class A {
    shared {
        private let T int32
        private let Q int32
        private let Overwritten int32 = 10
        private let Label string?
        private let M int32
        private let N int32
        private let Holder Pair
        init {
            T = 5
            A.Q = 7
            Overwritten = 12
            A.Overwritten += 3
            Label ??= "ok"
            M, N = 13, 14
            Holder.X = 15
        }
    }
    func Read() string -> "${T}:${Q}:${Overwritten}:${Label}:${M}:${N}:${Holder.X}"
}

class B {
    shared {
        private let U int32
        init {
            Console.WriteLine(1)
            U = 6
        }
    }
    func Read() int32 -> U
}

shared class S {
    private let V int32
    init {
        V = 8
    }
    func Read() int32 -> V
}

struct Val {
    shared {
        private let W int32
        init {
            Val.W = 9
        }
        func Read() int32 -> W
    }
}

partial class Part {
    shared {
        private let Z int32
    }
}

partial class Part {
    shared {
        init {
            Z = 16
        }
        func Read() int32 -> Z
    }
}

class Box[T] {
    shared {
        private let Tag int32
        private let Info string
        public let Holder Pair
        public let Observed int32
        init {
            Tag = 20
            Box[T].Tag += 1
            Box[T].Info = typeof(T).Name
            Holder = Pair{X: 10}
            Holder.X = 11
            Box[T].Holder.X = 12
            Observed = Box[int32].Holder.Bump()
        }
        func Read() string -> "${Tag}:${Info}:${Holder.X}:${Observed}"
    }
}

class Outer[U] {
    class Inner[T] {
        shared {
            private let Key string
            init {
                Outer[U].Inner[T].Key = "${typeof(U).Name}-${typeof(T).Name}"
            }
            func Read() string -> Key
        }
    }
}

func Main() {
    Console.WriteLine(A().Read())
    Console.WriteLine(B().Read())
    Console.WriteLine(B().Read())
    Console.WriteLine(S.Read())
    Console.WriteLine(Val.Read())
    Console.WriteLine(Part.Read())
    Console.WriteLine(Box[int32].Read())
    Console.WriteLine(Box[string].Read())
    Console.WriteLine(Box[int32].Holder.X)
    Console.WriteLine(Outer[int32].Inner[string].Read())
}`
        let tempDir = Directory.CreateTempSubdirectory("gs_issue6319_pos_").FullName
        try {
            let outPath = Path.Combine(tempDir, "test.dll")
            let (exit, output) = Compile(source, outPath, tempDir)
            Assert.True(exit == 0, "gsc failed: $output")
            Assert.True(File.Exists(outPath))
            IlVerifier.Verify(outPath)
            let stdout = RunEmitted(outPath, tempDir)
            let expected = string.Join(
                Environment.NewLine,
                []string{
                    "5:7:15:ok:13:14:15",
                    "1",
                    "6",
                    "6",
                    "8",
                    "9",
                    "16",
                    "21:Int32:12:13",
                    "21:String:12:13",
                    "12",
                    "Int32-String",
                    ""
                }
            )
            Assert.Equal(expected, stdout)
            let alc = AssemblyLoadContext("issue6319-initonly", isCollectible: true)
            try {
                let asm = alc.LoadFromStream(MemoryStream(File.ReadAllBytes(outPath)))
                let typeA = asm.GetTypes().Single((t Type) -> t.Name == "A")
                let fieldT = typeA.GetField("T", BindingFlags.NonPublic | BindingFlags.Static) ??
                    throw InvalidOperationException("field 'T' not found")
                Assert.True(fieldT.IsInitOnly, "shared `let` field must retain CLR InitOnly")
                Assert.True(fieldT.IsStatic, "shared `let` field must be static")
                Assert.NotNull(typeA.TypeInitializer)
                Assert.Equal(0, int32(typeA.Attributes & TypeAttributes.BeforeFieldInit))
                let typeBox = asm.GetTypes().Single((t Type) -> t.Name == "Box`1")
                let fieldTag = typeBox.GetField("Tag", BindingFlags.NonPublic | BindingFlags.Static) ??
                    throw InvalidOperationException("field 'Tag' not found")
                Assert.True(fieldTag.IsInitOnly, "generic shared `let` field must retain CLR InitOnly")
                let fieldHolder = typeBox.GetField("Holder", BindingFlags.Public | BindingFlags.Static) ??
                    throw InvalidOperationException("field 'Holder' not found")
                Assert.True(fieldHolder.IsInitOnly, "generic shared readonly struct field must retain CLR InitOnly")
            } finally {
                alc.Unload()
            }
        } finally {
            TryDeleteDirectory(tempDir)
        }
    }

    @Fact
    func SharedLetField_ForbiddenWrites_ReportGS0127WithExactSpansAndNoImage() {
        // Issue #6319 negative controls: outside own direct `shared { init { ... } }`,
        // static `let` fields remain read-only (`GS0127`) with no emitted image.
        let source = `package P
import System

struct Pair {
    var X int32
}

open class Base {
    shared {
        protected let B int32
        init {
            B = 1
        }
    }
}

class Other {
    shared {
        public let X int32
        init {
            X = 2
        }
    }
}

class Host : Base {
    shared {
        private let T int32
        private let N string?
        private let Holder Pair
        private const C int32 = 1
        private let BadInit int32 = {
            T = 16
            0
        }
        init {
            let f = () -> {
                T = 4
            }
            let g = func() {
                T = 5
            }
            func Set() {
                T = 6
            }
            Base.B = 7
            Host.B = 8
            Other.X = 12
            C = 15
            let loc = 1
            loc = 2
            String.Empty = "x"
            f()
            g()
            Set()
        }
        func SharedMethod() {
            T = 1
            T += 1
            N ??= "x"
            Holder.X = 1
        }
        prop SharedProp int32 {
            get {
                T = 3
                return T
            }
        }
    }
    init() {
        T = 2
    }
    class Nested {
        shared {
            public let InnerField int32
            init {
                T = 9
                Host.T = 10
                InnerField = 1
            }
        }
    }
}

class OuterHost {
    shared {
        init {
            Nested.InnerField = 11
        }
    }
    class Nested {
        shared {
            public let InnerField int32
            init {
                InnerField = 1
            }
        }
    }
}

class Box[T] {
    shared {
        public let Tag int32
        public let Holder Pair
        init {
            Box[int32].Tag = 13
            Box[int32].Holder.X = 14
        }
    }
}

class GenOuter[U] {
    class GenInner[T] {
        shared {
            public let V int32
            init {
                GenOuter[int32].GenInner[T].V = 17
            }
        }
    }
}`
        let tempDir = Directory.CreateTempSubdirectory("gs_issue6319_neg_").FullName
        try {
            let outPath = Path.Combine(tempDir, "test.dll")
            let (exit, output) = Compile(source, outPath, tempDir)
            Assert.NotEqual(0, exit)
            Assert.False(File.Exists(outPath), "rejected program must emit no output image")
            let expectedSpans = []string{
                "test.gs(33,15,33,16): error GS0127: Variable 'T'",
                "test.gs(38,19,38,20): error GS0127: Variable 'T'",
                "test.gs(41,19,41,20): error GS0127: Variable 'T'",
                "test.gs(44,19,44,20): error GS0127: Variable 'T'",
                "test.gs(46,20,46,21): error GS0127: Variable 'B'",
                "test.gs(47,20,47,21): error GS0127: Variable 'B'",
                "test.gs(48,21,48,22): error GS0127: Variable 'X'",
                "test.gs(49,15,49,16): error GS0127: Variable 'C'",
                "test.gs(51,17,51,18): error GS0127: Variable 'loc'",
                "test.gs(52,26,52,27): error GS0127: Variable 'Empty'",
                "test.gs(58,15,58,16): error GS0127: Variable 'T'",
                "test.gs(59,15,59,17): error GS0127: Variable 'T'",
                "test.gs(60,15,60,18): error GS0127: Variable 'N'",
                "test.gs(61,22,61,23): error GS0127: Variable 'Holder'",
                "test.gs(65,19,65,20): error GS0127: Variable 'T'",
                "test.gs(71,11,71,12): error GS0127: Variable 'T'",
                "test.gs(77,19,77,20): error GS0127: Variable 'T'",
                "test.gs(78,24,78,25): error GS0127: Variable 'T'",
                "test.gs(88,31,88,32): error GS0127: Variable 'InnerField'",
                "test.gs(106,28,106,29): error GS0127: Variable 'Tag'",
                "test.gs(117,47,117,48): error GS0127: Variable 'V'"
            }
            Assert.NotEmpty(expectedSpans)
            for expectedSpan in expectedSpans {
                Assert.Contains(expectedSpan, output, StringComparison.Ordinal)
            }
            // Closed generic struct-member write (`Box[int32].Holder.X = 14`) must also be rejected.
            Assert.Contains("test.gs(107,33,107,34): error GS0499:", output, StringComparison.Ordinal)
            // Interface `shared` blocks do not support `init` blocks (`GS0330`), so interface static
            // `let` fields remain declaration-initializer-only.
            let ifaceOutPath = Path.Combine(tempDir, "iface.dll")
            let (ifaceExit, ifaceOutput) = Compile(`package P
interface I {
    shared {
        let X int32
        init {
            X = 1
        }
    }
}`, ifaceOutPath, tempDir)
            Assert.NotEqual(0, ifaceExit)
            Assert.False(File.Exists(ifaceOutPath), "rejected interface shared init must emit no output image")
            Assert.Contains("test.gs(5,9,5,13): error GS0330:", ifaceOutput, StringComparison.Ordinal)
        } finally {
            TryDeleteDirectory(tempDir)
        }
    }

    shared {
        private func Emit(source string) IReadOnlyList[Diagnostic] {
            let tree = SyntaxTree.Parse(SourceText.From(source, "issue947.gs"))
            let compilation = Compilation(tree)
            using let peStream = MemoryStream()
            let result = compilation.Emit(peStream, refStream: nil)
            return result.Diagnostics
        }

        private func CompileAndRun(source string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_issue947_").FullName
            try {
                let outPath = Path.Combine(tempDir, "test.dll")
                let (exit, output) = Compile(source, outPath, tempDir)
                Assert.True(exit == 0, "gsc failed: $output")
                IlVerifier.Verify(outPath)
                return RunEmitted(outPath, tempDir)
            } finally {
                TryDeleteDirectory(tempDir)
            }
        }

        private func RunEmitted(outPath string, tempDir string) string {
            let psi = ProcessStartInfo("dotnet"){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                WorkingDirectory = tempDir
            }
            psi.ArgumentList.Add("exec")
            psi.ArgumentList.Add("--runtimeconfig")
            psi.ArgumentList.Add(Path.ChangeExtension(outPath, ".runtimeconfig.json"))
            psi.ArgumentList.Add(outPath)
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
        }

        private func Compile(source string, outPath string, tempDir string)(Exit int32, Output string) {
            let srcPath = Path.Combine(tempDir, "test.gs")
            File.WriteAllText(srcPath, source)
            let args = List[string]{"/out:" + outPath, "/target:exe", "/targetframework:net10.0", "/nowarn:GS9100"}
            for bcl in BclReferences.Value {
                args.Add("/r:" + bcl)
            }
            args.Add(srcPath)
            using let compileOut = StringWriter()
            using let compileErr = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(compileOut)
            Console.SetError(compileErr)
            var compileExit int32
            try {
                compileExit = Program.Main(args.ToArray())
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            return (compileExit, (`stdout:
` + "$compileOut" + `
stderr:
` + "$compileErr"))
        }

        private func TryDeleteDirectory(dir string) {
            try {
                Directory.Delete(dir, recursive: true)
            } catch {
                // Best-effort cleanup; the OS reclaims scratch directories later.

            }
        }

        private let BclReferences Lazy[IReadOnlyList[string]] = Lazy[IReadOnlyList[string]](
            func () IReadOnlyList[string] {
                let runtimeDir string? = Path.GetDirectoryName(typeof(object).Assembly.Location)
                if string.IsNullOrEmpty(runtimeDir) || !Directory.Exists(runtimeDir) {
                    return Array.Empty[string]()
                }
                return Directory
                    .EnumerateFiles(runtimeDir, "*.dll", SearchOption.TopDirectoryOnly)
                    .Where(
                    (p string) -> {
                        let name = Path.GetFileName(p)
                        return name.StartsWith("System.", StringComparison.OrdinalIgnoreCase) || string.Equals(
                            name,
                            "mscorlib.dll",
                            StringComparison.OrdinalIgnoreCase
                        ) ||
                            string.Equals(name, "netstandard.dll", StringComparison.OrdinalIgnoreCase)
                    }
                )
                    .ToList()
            }
        )
    }
}
