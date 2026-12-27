// <copyright file="Issue6288ClrGenericDelegateEmitTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Diagnostics
import System.IO
import Xunit

/// Issue #6288 & #6286: CLR generic delegate construction (`Action[int32](Nop)`,
/// `EventHandler[int32](H)`, `Func[int32, int32](...)`) and arity-disambiguated
/// generic CLR conversions (`Comparer[int32](obj)`) compile to verifiable IL
/// and execute with expected runtime behavior.
open class Issue6288ClrGenericDelegateEmitTests {
    @Fact
    func ClrGenericDelegatesAndComparerConversion_CompileVerifyAndExecute() {
        let output = CompileAndRun(`package P
import System
import System.Collections
import System.Collections.Generic

class Item {
    let Value int32
    init(v int32) { Value = v }
}

class Log {
    shared {
        var Text string = ""
    }
}

func Nop(x int32) {
    Log.Text = Log.Text + "A:" + x.ToString() + ";"
}

func H(sender object?, e int32) {
    Log.Text = Log.Text + "E:" + (sender == nil).ToString() + ":" + e.ToString() + ";"
}

func Double(x int32) int32 -> x * 2

func HandleItem(item Item) {
    Log.Text = Log.Text + "I:" + item.Value.ToString() + ";"
}

func Main() {
    let a = Action[int32](Nop)
    let b = EventHandler[int32](H)
    let f = Func[int32, int32](Double)
    let l = Action[int32](x -> { Log.Text = Log.Text + "L:" + x.ToString() + ";" })
    let q = System.Action[int32](Nop)
    let u = Action[Item](HandleItem)

    a(7)
    b(nil, 9)
    l(11)
    q(13)
    u(Item(42))

    let raw object = Comparer[int32].Default
    let cmp = Comparer[int32](raw)
    let order = cmp.Compare(1, 2)

    Console.WriteLine(Log.Text + "F:" + f(21).ToString() + ";C:" + order.ToString())
}
`)
        Assert.Equal("A:7;E:True:9;L:11;A:13;I:42;F:42;C:-1${Environment.NewLine}", output)
    }

    @Fact
    func ClrTypeAliasesWithSourceTypeArguments_CastConstructAndExecuteWithoutErasure() {
        let output = CompileAndRun(`package P
import System
import System.Collections
import System.Collections.Generic

class Item : IComparable[Item] {
    let Value int32
    init(v int32) { Value = v }
    func CompareTo(other Item?) int32 {
        if other == nil {
            return 1
        }
        return Value.CompareTo(other.Value)
    }
}

type ItemComparer = Comparer[Item]
type ItemAction = Action[Item]
type ItemList = List[Item]

class Log {
    shared {
        var Text string = ""
    }
}

func HandleItem(item Item) {
    Log.Text = Log.Text + "I:" + item.Value.ToString() + ";"
}

func Main() {
    let raw object = Comparer[Item].Default
    let cmp ItemComparer = ItemComparer(raw)
    let order = cmp.Compare(Item(1), Item(2))

    let act ItemAction = ItemAction(HandleItem)
    let list ItemList = ItemList()
    list.Add(Item(99))
    act(list[0])

    Console.WriteLine(Log.Text + "O:" + order.ToString() + ";N:" + list.Count.ToString())
}
`)
        Assert.Equal("I:99;O:-1;N:1${Environment.NewLine}", output)
    }

    @Fact
    func ClrComparerAliasWithSourceTypeArgument_CastsAtRuntimeWithoutInvalidCastException() {
        let output = CompileAndRun(`package P
import System
import System.Collections
import System.Collections.Generic

class Item : IComparable[Item] {
    let Value int32
    init(v int32) { Value = v }
    func CompareTo(other Item?) int32 {
        if other == nil {
            return 1
        }
        return Value.CompareTo(other.Value)
    }
}

type ItemComparer = Comparer[Item]

func Main() {
    let raw object = Comparer[Item].Default
    let cmp = ItemComparer(raw)
    Console.WriteLine(cmp.Compare(Item(1), Item(2)))
}
`)
        Assert.Equal("-1${Environment.NewLine}", output)
    }

    shared {
        private func CompileAndRun(source string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_6288_").FullName
            try {
                let srcPath = Path.Combine(tempDir, "test.gs")
                let outPath = Path.Combine(tempDir, "test.dll")
                File.WriteAllText(srcPath, source)
                using let compileOut = StringWriter()
                using let compileErr = StringWriter()
                let prevOut = Console.Out
                let prevErr = Console.Error
                Console.SetOut(compileOut)
                Console.SetError(compileErr)
                var compileExit int32
                try {
                    compileExit = Program.Main(
                        []string{"/out:" + outPath, "/target:exe", "/targetframework:net10.0", srcPath}
                    )
                } finally {
                    Console.SetOut(prevOut)
                    Console.SetError(prevErr)
                }
                let compileLog = compileOut.ToString() + compileErr.ToString()
                Assert.True(compileExit == 0, compileLog)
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
