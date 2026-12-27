// <copyright file="Issue6283InstanceAndExtensionCandidateSetEmitTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import GSharp.Tests
import System
import System.Diagnostics
import System.IO
import Xunit

/// Issue #6283: verifies end-to-end emission, IL verification, and runtime dispatch when source
/// classes, structs, interfaces, and callable fields/properties coexist with same-named extension
/// methods in the same package, another package, or a referenced library.
open class Issue6283InstanceAndExtensionCandidateSetEmitTests {
    @Fact
    func AllFourShapesAndPrecedence_CompileVerifyAndDispatchAtRuntime() {
        const extSource = `package ExtPkg

public func (x AppPkg.CrossBox) M[T](v T) string -> "cross-ext:" + v!!.ToString()
`
        const appSource = `package AppPkg
import System
import ExtPkg

public class CrossBox {
    public init() {}
    public func M(x int32) string -> "cross-inst:" + x.ToString()
}

class SameBox {
    init() {}
    func M(x int32) string -> "inst:" + x.ToString()
    func Same(x int32) string -> "same-inst:" + x.ToString()
}

struct ValBox {
    var Tag int32
    func M(x int32) string -> "struct-inst:" + (x + Tag).ToString()
}

interface IBox {
    func M(x int32) string;
}

class IBoxImpl : IBox {
    init() {}
    func M(x int32) string -> "iface-inst:" + x.ToString()
}

class FieldBox {
    var M (int32) -> string
    init() {
        M = (x int32) -> "field:" + x.ToString()
    }
}

class PropBox {
    prop M (int32) -> string -> (x int32) -> "prop:" + x.ToString()
    init() {}
}

func (c SameBox) M[T](x T) string -> "ext:" + x!!.ToString()
func (c SameBox) Same(x int32) string -> "same-ext:" + x.ToString()
func (s ValBox) M[T](x T) string -> "struct-ext:" + x!!.ToString()
func (i IBox) M[T](x T) string -> "iface-ext:" + x!!.ToString()
func (f FieldBox) M[T](x T) string -> "field-ext:" + x!!.ToString()
func (p PropBox) M[T](x T) string -> "prop-ext:" + x!!.ToString()

func Main() {
    let c = SameBox()
    let s = ValBox{Tag: 5}
    let i IBox = IBoxImpl()
    let f = FieldBox()
    let p = PropBox()
    let x = CrossBox()
    let readField (int32) -> string = f.M

    Console.WriteLine(c.M(1))
    Console.WriteLine(c.M("a"))
    Console.WriteLine(c.M[int32](2))
    Console.WriteLine(c.Same(3))
    Console.WriteLine(s.M(1))
    Console.WriteLine(s.M("b"))
    Console.WriteLine(s.M[int32](4))
    Console.WriteLine(i.M(1))
    Console.WriteLine(i.M("c"))
    Console.WriteLine(i.M[int32](5))
    Console.WriteLine(f.M(1))
    Console.WriteLine(f.M("d"))
    Console.WriteLine(f.M[int32](6))
    Console.WriteLine(readField(7))
    Console.WriteLine(p.M(1))
    Console.WriteLine(p.M("e"))
    Console.WriteLine(p.M[int32](8))
    Console.WriteLine(x.M(1))
    Console.WriteLine(x.M("f"))
    Console.WriteLine(x.M[int32](9))
}
`
        let output = CompileAndRun([]string{appSource, extSource})
        let expected = string.Join(
            Environment.NewLine,
            []string{
                "inst:1",
                "ext:a",
                "ext:2",
                "same-inst:3",
                "struct-inst:6",
                "struct-ext:b",
                "struct-ext:4",
                "iface-inst:1",
                "iface-ext:c",
                "iface-ext:5",
                "field:1",
                "field-ext:d",
                "field-ext:6",
                "field:7",
                "prop:1",
                "prop-ext:e",
                "prop-ext:8",
                "cross-inst:1",
                "cross-ext:f",
                "cross-ext:9"
            }
        ) +
            Environment.NewLine
        Assert.Equal(expected, output)
    }

    @Fact
    func SourceClassInstanceMethod_DispatchesToReferencedLibraryExtension() {
        const libSource = `package RefExtLib
import System

public func (o object) M[T](x T) string -> "ref-ext:" + x!!.ToString()
`
        const appSource = `package AppPkg
import System
import RefExtLib

class LocalC {
    init() {}
    func M(x int32) string -> "local-inst:" + x.ToString()
}

func Main() {
    let c = LocalC()
    Console.WriteLine(c.M(1))
    Console.WriteLine(c.M("z"))
    Console.WriteLine(c.M[int32](2))
}
`
        let output = CompileWithLibraryAndRun(libSource, appSource)
        let expected = string.Join(Environment.NewLine, []string{"local-inst:1", "ref-ext:z", "ref-ext:2"}) +
            Environment.NewLine
        Assert.Equal(expected, output)
    }

    @Fact
    func ContextualLambdasMethodGroupsNamedClrDelegatesAndDeferredBlocks_DispatchCorrectlyAtRuntime() {
        const appSource = `package ReviewCases
import System

class LambdaFieldBox {
    var M ((int32) -> int32) -> int32
    init() {
        M = (f (int32) -> int32) -> f(10)
    }
}

class LambdaFieldWithIntExt {
    var M ((int32) -> int32) -> int32
    init() {
        M = (f (int32) -> int32) -> f(20)
    }
}

class Mapper {
    init() {}
    func Map[T](value int32, f Func[int32, T]) T -> f(value)
}

class ClrDelegateField {
    var M Func[int32, int32]
    init() {
        M = (x int32) -> x + 1
    }
}

interface IGen[T] {
    func M(f (T) -> T) T;
}

class GenImpl[T] : IGen[T] {
    let Val T
    init(v T) { Val = v }
    func M(f (T) -> T) T -> f(Val)
}

class MixedLambdaBox {
    init() {}
    func M(x int32, f (int32) -> int32) int32 -> f(x)
}

class BlockFallbackBox {
    var M (int32) -> int32
    init() {
        M = (x int32) -> x + 1
    }
}

func (c LambdaFieldBox) M(f (string) -> string) string -> f("wrong")
func (c LambdaFieldWithIntExt) M(x int32) int32 -> 999
func (m Mapper) Map(value int32, f Func[int32, string]) string -> "wrong-ext"
func (h ClrDelegateField) M(arg int32) int32 -> 99
func (c MixedLambdaBox) M(x string, f (string) -> int32) int32 -> f(x)
func (c BlockFallbackBox) M(f (int32) -> int32) int32 -> f(41)

func Forward[T](i IGen[T]) T -> i.M((x) -> x)

func Main() {
    let lf = LambdaFieldBox()
    let lfi = LambdaFieldWithIntExt()
    let m = Mapper()
    let cdf = ClrDelegateField()
    let g IGen[string] = GenImpl[string]("ok")
    let ml = MixedLambdaBox()
    let bf = BlockFallbackBox()

    Console.WriteLine(lf.M(x -> x + 1))
    Console.WriteLine(lfi.M(x -> x + 2))
    Console.WriteLine(m.Map(9, Convert.ToString))
    Console.WriteLine(cdf.M(arg: 1))
    Console.WriteLine(Forward[string](g))
    Console.WriteLine(ml.M("hello", s -> s.Length))
    Console.WriteLine(bf.M({ (x) -> x + 1 }))
}
`
        let output = CompileAndRun([]string{appSource})
        let expected = string.Join(Environment.NewLine, []string{"11", "22", "9", "2", "ok", "5", "42"}) +
            Environment.NewLine
        Assert.Equal(expected, output)
    }

    @Fact
    func ImportedExtension_DefersUnusedCallablePropertyGetterEffects() {
        const libSource = `package RefExtLib
import System

public func (o object) M(s string) string -> "imp-str:" + s
`
        const appSource = `package AppPkg
import System
import RefExtLib

class Box {
    let Value string
    init(v string) { Value = v }
}

var g Box? = Box("kept")

class Holder {
    prop M (int32) -> int32 {
        get {
            g = nil
            return (x int32) -> x + 1
        }
    }
    init() {}
}

let h = Holder()
if g != nil {
    Console.WriteLine(h.M(g.Value))
}
`
        let output = CompileWithLibraryAndRun(libSource, appSource)
        Assert.Equal("imp-str:kept" + Environment.NewLine, output)
    }

    @Fact
    func ImportedExtension_ProvidesContextualLambdaTargetForSourceReceiver() {
        const libSource = `package RefExtLib
import System

public func (o object) L(f Func[int32, int32]) int32 -> f(41)
`
        const appSource = `package AppPkg
import System
import RefExtLib

class WithStrMethod {
    init() {}
    func L(s string) string -> "inst:" + s
}

class OptFieldHolder[T] {
    var M T
    init(m T) { M = m }
}

func MakeOptHolder[T](m T) OptFieldHolder[T] -> OptFieldHolder[T](m)

class RetMapper {
    init() {}
    func Map[T](f (int32) -> T) T -> f(1)
}

func (h OptFieldHolder[T]) M[T](y int32) int32 -> 99

func Main() {
    let w = WithStrMethod()
    Console.WriteLine(w.L(x -> x + 1))
    let opt = MakeOptHolder((x int32 = 7, y int32) -> x + y)
    Console.WriteLine(opt.M(y: 3))
    let rm = RetMapper()
    Console.WriteLine(rm.Map(x -> x + 41))
}
`
        let output = CompileWithLibraryAndRun(libSource, appSource)
        let expected = string.Join(Environment.NewLine, []string{"42", "10", "42"}) + Environment.NewLine
        Assert.Equal(expected, output)
    }

    @Fact
    func SourceClassWithImportedBaseAndIDisposable_DispatchesImportedDisposableExtensionLambda() {
        const libSource = `package RefExtLib
import System

public func (d IDisposable) M(f Func[int32, int32]) int32 -> f(41)
`
        const appSource = `package AppPkg
import System
import RefExtLib

class DerivedDisposable : Exception, IDisposable {
    init() {}
    func M(s string) string -> "inst:" + s
    func Dispose() {}
}

func Main() {
    let c = DerivedDisposable()
    Console.WriteLine(c.M("hi"))
    Console.WriteLine(c.M(x -> x + 1))
}
`
        let output = CompileWithLibraryAndRun(libSource, appSource)
        let expected = string.Join(Environment.NewLine, []string{"inst:hi", "42"}) + Environment.NewLine
        Assert.Equal(expected, output)
    }

    shared {
        private func CompileAndRun(sources []string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_6283_").FullName
            try {
                let paths = [sources.Length]string
                for var i = 0; i < sources.Length; i++ {
                    paths[i] = Path.Combine(tempDir, "src_${i}.gs")
                    File.WriteAllText(paths[i], sources[i])
                }
                let outPath = Path.Combine(tempDir, "test.dll")
                let args = [paths.Length + 3]string
                args[0] = "/out:" + outPath
                args[1] = "/target:exe"
                args[2] = "/targetframework:net10.0"
                for var i = 0; i < paths.Length; i++ {
                    args[i + 3] = paths[i]
                }
                RunCompiler(args)
                IlVerifier.Verify(outPath)
                return ExecDll(tempDir, outPath)
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }

        @RawProgramOutput
        private func CompileWithLibraryAndRun(libSource string, appSource string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_6283_lib_").FullName
            try {
                let libSrcPath = Path.Combine(tempDir, "lib.gs")
                let libOutPath = Path.Combine(tempDir, "RefExtLib.dll")
                File.WriteAllText(libSrcPath, libSource)
                RunCompiler([]string{"/out:" + libOutPath, "/target:library", "/targetframework:net10.0", libSrcPath})
                IlVerifier.Verify(libOutPath)

                let appSrcPath = Path.Combine(tempDir, "app.gs")
                let appOutPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(appSrcPath, appSource)
                RunCompiler(
                    []string{
                        "/out:" + appOutPath,
                        "/target:exe",
                        "/targetframework:net10.0",
                        "/r:" + libOutPath,
                        appSrcPath
                    }
                )
                IlVerifier.Verify(appOutPath, additionalReferences: []string{libOutPath})
                return ExecDll(tempDir, appOutPath)
            } finally {
                try {
                    Directory.Delete(tempDir, recursive: true)
                } catch {
                    /* The test result does not depend on deleting its temporary directory. */
                }
            }
        }

        private func RunCompiler(args []string) {
            using let compileOut = StringWriter()
            using let compileErr = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(compileOut)
            Console.SetError(compileErr)
            var compileExit int32
            try {
                compileExit = Program.Main(args)
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            let compileLog = compileOut.ToString() + compileErr.ToString()
            Assert.True(compileExit == 0, compileLog)
        }

        private func ExecDll(tempDir string, outPath string) string {
            let runtimeConfigPath = Path.Combine(tempDir, "test.runtimeconfig.json")
            File.WriteAllText(runtimeConfigPath, `{
  "runtimeOptions": {
    "tfm": "net10.0",
    "framework": {
      "name": "Microsoft.NETCore.App",
      "version": "10.0.0"
    }
  }
}`)
            let psi = ProcessStartInfo("dotnet", "\"" + outPath + "\""){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            }
            using let proc = Process.Start(psi)!!
            let stdout = proc.StandardOutput.ReadToEnd()
            let stderr = proc.StandardError.ReadToEnd()
            proc.WaitForExit()
            Assert.True(proc.ExitCode == 0, "Exit ${proc.ExitCode}: ${stderr}")
            return stdout
        }
    }
}
