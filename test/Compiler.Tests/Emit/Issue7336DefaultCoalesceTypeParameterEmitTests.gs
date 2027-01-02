// <copyright file="Issue7336DefaultCoalesceTypeParameterEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Diagnostics
import System.IO
import System.Linq
import Xunit

/// Issue #7336: in `(c ? default : v) ?? w` with `v` of a type parameter, an argument typed `default`
/// from `v`. For a value type argument that is a zero and not nil, so an `object` parameter received
/// `0` where the initializer of an `object` variable received `w`.
open class Issue7336DefaultCoalesceTypeParameterEmitTests {
    @Fact
    func Argument_WithObjectTarget_MeansTheSameAsInitializer() {
        let source = `package P7336
import System
import System.Collections.Generic
func Show(x object) { Console.Write("${x};") }
func Params(xs ...object) { for x in xs { Console.Write("${x};") } }
func Explicit[U](x U) { Console.Write("${x};") }
func Both[T](a object, b T) { Console.Write("${a};${b};") }
func Cnt(c bool) bool {
    Console.Write("cond;")
    return c
}
class Box { init(x object) { Console.Write("${x};") } }
class Index { prop this[k object] string { get { return "${k};" } } }
class H[T] {
    func Run(c bool, v T, w T) {
        let r object = (c ? default : v) ?? w
        Show(r)
        Show((Cnt(c) ? default : v) ?? w)
        Show(c ? (c ? default : v) ?? w : w)
        Params((c ? default : v) ?? w)
        Explicit[object]((c ? default : v) ?? w)
        Both((c ? default : v) ?? w, (c ? default : v) ?? w)
        Box((c ? default : v) ?? w)
        Console.Write(Index()[(c ? default : v) ?? w])
        let a Action[object] = (x object) -> Show(x)
        a((c ? default : v) ?? w)
        let l = List[object]()
        l.Add((c ? default : v) ?? w)
        Show(l[0])
        Console.Write((c ? default : v) ?? w)
        Console.WriteLine(";")
    }
}
func Main() {
    H[int32]().Run(true, 2, 9)
    H[int32]().Run(false, 2, 9)
}`
        // `Both` takes the first argument as `object` and infers `T` from the second, which keeps
        // the type of the sibling: its `default` is a zero.
        let expected = "9;cond;9;9;9;9;9;0;9;9;9;9;9;\n" + "2;cond;2;9;2;2;2;2;2;2;2;2;2;\n"
        Assert.Equal(expected.ReplaceLineEndings(Environment.NewLine), CompileAndRun(source))
    }

    @Fact
    func Argument_WithTypeParameterTarget_KeepsTheTypeOfTheSibling() {
        let source = `package P7336Generic
import System
func Infer[U](x U) { Console.Write("${x};") }
class H[T] {
    func Show(x T) { Console.Write("${x};") }
    func Run(c bool, v T, w T) {
        let r T = (c ? default : v) ?? w
        Show(r)
        Show((c ? default : v) ?? w)
        Infer((c ? default : v) ?? w)
    }
}
func Main() {
    H[int32]().Run(true, 2, 9)
}`
        Assert.Equal("0;0;0;", CompileAndRun(source))
    }

    /// The value is converted, not bound again, so a warning inside the `??` is reported once.
    @Fact
    func WarningInsideTheCoalesce_IsReportedOnce() {
        let source = `package P7336Warning
class H[T] {
    func Run(v T, w T) {
        var s = "a"
        let t (object, int32) = ((s!! == "a" ? default : v) ?? w, 1)
    }
}
`
        let compilation = Compilation(SyntaxTree.Parse(SourceText.From(source)))
        let diagnostics = compilation.GlobalScope.Diagnostics.Concat(compilation.BoundProgram.Diagnostics)
        Assert.Equal(1, diagnostics.Count((d) -> d.Id == "GS0536"))
    }

    /// The value is converted where it is bound. These shapes convert it after the scope of a name
    /// that the `??` uses has ended.
    @Fact
    func ConversionAfterTheScopeEnds_SeesTheSameNames() {
        let source = `package P7336Scopes
import System
func Show(x object) { Console.Write("${x};") }
func Call[U](f () -> U) object -> f()
class H[T] {
    func Run(c bool, maybe int32?, w T, o object) {
        Show(if let n = maybe { (n > 100 ? default : w) ?? w } else { o })
        Show(if let n = maybe { (n > 0 ? default : w) ?? w } else { o })
        Show(switch o { case k is int32: (k > 0 ? default : w) ?? w default: o })
        Show(switch w { case t is T: (c ? default : t) ?? w default: o })
        let f = () -> {
            if c {
                let deeper = w
                return (c ? default : deeper) ?? deeper
            }
            return o
        }
        Show(f())
        Show(Call(() -> (c ? default : w) ?? w))
        Console.WriteLine()
    }
}
func Main() {
    H[int32]().Run(true, 1, 9, 7)
    H[string]().Run(true, 1, "s", 7)
}`
        // `Call` infers `U` from the lambda, so the lambda returns `T` and its `default` is a zero.
        let expected = "9;9;9;9;9;0;\n" + "s;s;s;s;s;s;\n"
        Assert.Equal(expected.ReplaceLineEndings(Environment.NewLine), CompileAndRun(source))
    }

    /// Names that the `??` declares are declared once, and its operands are evaluated once.
    @Fact
    func Operands_AreDeclaredAndEvaluatedOnce() {
        let source = `package P7336Once
import System
import System.Threading.Tasks
data struct Point(X int32)
func Show(x object) { Console.Write("${x};") }
func Cnt() bool {
    Console.Write("cond;")
    return true
}
class H[T] {
    func Run(c bool, w T) {
        Show((Int32.TryParse("2", out var n) && !c ? default : w) ?? w)
        let t (object, int32) = ((Int32.TryParse("3", out var m) && !c ? default : w) ?? w, 1)
        Show("${n}${m}")
        Show(t.Item1)
        Show((Cnt() ? default : w) ?? w)
        let l = []object{(Cnt() ? default : w) ?? w}
        Show(l[0])
        var a object = "z"
        a = (c ? default : w) ?? w
        Show(a)
        Show(c ? (c ? default : w) ?? w : w)
        Show(if c { (c ? default : w) ?? w } else { w })
        Show(switch c { case true: (c ? default : w) ?? w default: w })
        Show((c ? default : w) ?? (c ? default : w) ?? w)
        Show(w ?? ((c ? default : w) ?? w))
        Show(((c ? default : w) ?? (c ? default : w)) ?? w)
        Show((c ? (c ? default : w) : w) ?? w)
        Show(w ?? (c ? default : w))
        try {
            Show((c ? default : w) ?? throw Exception("x"))
        } catch (e Exception) {
            Show(e.Message)
        }
    }
    async func Go(c bool, w T) {
        Show((c ? default : w) ?? await Later(w))
        Show((await Later(c) ? default : w) ?? w)
    }
    async func Later[X](w X) X {
        await Task.Yield()
        return w
    }
}
func Both[T](w T) {
    H[T]().Run(true, w)
    H[T]().Go(true, w).Wait()
    Console.WriteLine()
}
func Main() {
    Both[int32](9)
    Both[Point](Point(9))
    Both[int32?](9)
}`
        let line = "9;23;9;cond;9;cond;9;9;9;9;9;9;9;9;9;9;x;9;9;\n"
        let output = CompileAndRun(source).Replace("Point(X=9)", "9").Replace("Point { X = 9 }", "9")
        Assert.Equal((line + line + line).ReplaceLineEndings(Environment.NewLine), output)
    }

    /// The right operand already has the target type, so the `??` has it too and no conversion
    /// is necessary. The target still decides the `default`.
    @Fact
    func RightOperandOfTheTargetType_TakesNilFromTheTarget() {
        let source = `package P7336Identity
import System
import System.Collections.Generic
data struct Point(X int32)
func Show(x object) { Console.Write("${x};") }
func Params(xs ...object) { for x in xs { Console.Write("${x};") } }
class Box { init(x object) { Console.Write("${x};") } }
class Index { prop this[k object] string { get { return "${k};" } } }
class Writer { prop this[k object] string { get { return "" } set { Console.Write("${k};") } } }
open class Base { init(x object) { Console.Write("${x};") } }
class Derived[T] : Base {
    init(c bool, v T, o object) : base((c ? default : v) ?? o) { }
}
class H[T] {
    func Run(c bool, v T, o object) {
        let r object = (c ? default : v) ?? o
        Show(r)
        Show((c ? default : v) ?? o)
        Show(c ? (c ? default : v) ?? o : o)
        Show((c ? default : v) ?? (o ?? o))
        Show(((c ? default : v) ?? o) ?? o)
        Show((switch c { case true: (c ? default : v) ?? o default: o }) ?? o)
        Params((c ? default : v) ?? o)
        Box((c ? default : v) ?? o)
        Console.Write(Index()[(c ? default : v) ?? o])
        let l = List[object]()
        l.Add((c ? default : v) ?? o)
        Show(l[0])
        Console.Write((c ? default : v) ?? o)
        Console.Write(";")
        Show(x: (c ? default : v) ?? o)
        Show((((c ? default : v) ?? o)))
        let d = Dictionary[object, object]()
        d[o] = "k"
        d[v!!] = "z"
        Console.Write("${d[(c ? default : v) ?? o]};")
        let w = Writer()
        w[(c ? default : v) ?? o] = "x"
        let derived = Derived[T](c, v, o)
        let typed = List[object](){(c ? default : v) ?? o}
        Show(typed[0])
        Console.WriteLine(";")
    }
}
func Each[T](v T) {
    H[T]().Run(true, v, "w")
    H[T]().Run(false, v, "w")
}
func Main() {
    Each[int32](2)
    Each[string]("s")
    Each[Point](Point(3))
    Each[int32?](4)
}`
        var expected = ""
        for value in[]string{"2", "s", "P", "4"} {
            expected += "w;w;w;w;w;w;w;w;w;w;w;w;w;k;w;w;w;;\n"
            expected += "$value;$value;w;$value;$value;w;$value;$value;$value;$value;$value;$value;$value;z;$value;$value;$value;;\n"
        }
        let output = CompileAndRun(source).Replace("Point(X=3)", "P").Replace("Point { X = 3 }", "P")
        Assert.Equal(expected.ReplaceLineEndings(Environment.NewLine), output)
    }

    /// A local with an inferred type is not a target, so the `default` keeps the type of its sibling.
    @Fact
    func RightOperandOfAnObjectType_WithoutATarget_KeepsTheTypeOfTheSibling() {
        let source = `package P7336Inferred
import System
class H[T] {
    func Run(c bool, v T, o object) {
        var r = (c ? default : v) ?? o
        Console.Write("${r};")
    }
}
func Main() {
    H[int32]().Run(true, 2, 9)
}`
        Assert.Equal("0;", CompileAndRun(source))
    }

    /// The async rewrite rebuilds a block that holds an `await`. It must keep the marker.
    @Fact
    func AwaitInTheCoalesce_TakesNilFromTheTarget() {
        let source = `package P7336Await
import System
import System.Threading.Tasks
func Show(x object) { Console.Write("${x};") }
class H[T] {
    async func Go(c bool, v T, o object) {
        Show((c ? default : v) ?? await Later[object](o))
        Show((await Later[bool](c) ? default : v) ?? o)
    }
    async func Later[X](w X) X {
        await Task.Yield()
        return w
    }
}
func Main() {
    H[int32]().Go(true, 2, "w").Wait()
}`
        Assert.Equal("w;w;", CompileAndRun(source))
    }

    shared {
        private func CompileAndRun(source string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_7336_exe_").FullName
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
                IlVerifier.Verify(dllPath)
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
    }
}
