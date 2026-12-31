// <copyright file="Issue773GenericReceiverExtensionEmitTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import System
import System.Diagnostics
import System.IO
import Xunit
import Xunit.Sdk

/// Issue #773 / ADR-0084 §L2 follow-up. End-to-end emit + IL-verify
/// coverage for user-defined extension methods whose receiver type
/// carries a function-level type parameter. The pre-fix binder reported
/// GS0159 "Cannot find function" for every call site below; after the
/// fix the binder finds the candidate via receiver unification, the
/// emitter lowers the call through the existing type-erased generic
/// path, and `ilverify` accepts the produced IL.
open class Issue773GenericReceiverExtensionEmitTests {
    @Fact
    func IEnumerableT_Extension_Dispatches_Int32Slice_Repro() {
        let source = `package P
import System
import System.Collections.Generic

func (self IEnumerable[T]) MyFirst[T any](fb T) T {
    return fb
}

var arr = []int32{10, 20, 30}
Console.WriteLine(arr.MyFirst(99))`
        let output = CompileAndRun(source)
        Assert.Equal("99${Environment.NewLine}", output)
    }

    @Fact
    func SequenceT_HeadOr_Dispatches_Int32Slice() {
        let source = `package P
import System

func (self sequence[T]) HeadOr[T](fb T) T {
    return fb
}

var arr = []int32{1, 2, 3}
Console.WriteLine(arr.HeadOr(7))`
        let output = CompileAndRun(source)
        Assert.Equal("7${Environment.NewLine}", output)
    }

    @Fact
    func SequenceT_HeadOr_Dispatches_StringSlice() {
        let source = `package P
import System

func (self sequence[T]) HeadOr[T](fb T) T {
    return fb
}

var arr = []string{"a", "b"}
Console.WriteLine(arr.HeadOr("z"))`
        let output = CompileAndRun(source)
        Assert.Equal("z${Environment.NewLine}", output)
    }

    @Fact
    func NullableReceiver_Extension_Dispatches_OnStringNullable_NoBodyNullCheck() {
        // The dispatch path (binder + emit) works for `(self T?)` over
        // a reference-typed nullable. The body intentionally avoids
        // comparing an open `T` against `nil` — that pattern stays in
        // the binding-focused Core.Tests coverage; the end-to-end emit gap
        // for it is tracked as a follow-up to this issue.
        let source = `package P
import System

func (self T?) AlwaysFallback[T](fb T) T {
    return fb
}

var s string? = nil
Console.WriteLine(s.AlwaysFallback("def"))`
        Issue6040GenericNullableReturnDriverTests.CheckRejectedAnnotations(source, []string{"T"}, 1)
        let output = CompileAndRun(source.Replace("AlwaysFallback[T]", "AlwaysFallback[T class?]"))
        Assert.Equal("def${Environment.NewLine}", output)
    }

    @Fact
    func DictionaryReceiver_TwoTypeParameters_Dispatches() {
        let source = `package P
import System
import System.Collections.Generic

func (self Dictionary[K, V]) MyCount[K, V]() int32 {
    return 42
}

var d = Dictionary[string, int32]()
Console.WriteLine(d.MyCount())`
        let output = CompileAndRun(source)
        Assert.Equal("42${Environment.NewLine}", output)
    }

    @Fact
    func SliceT_Extension_Dispatches_OnInt32Slice() {
        let source = `package P
import System

func (self []T) FirstOr[T](fb T) T {
    return fb
}

var a = []int32{1, 2, 3}
Console.WriteLine(a.FirstOr(99))`
        let output = CompileAndRun(source)
        Assert.Equal("99${Environment.NewLine}", output)
    }

    @Fact
    func NativeCollectionReceiversInferNestedTypeArguments() {
        let output = CompileAndRun(`package P
import System
import System.Collections.Generic

func (q chan[List[T]]) ListElement[T]() string -> "list"
func (q in chan[List[T]]) ReadElement[T]() string -> "in"
func (q out chan[Action[T]]) WriteElement[T]() string -> "out"
func (q chan[Action[T]]) DelegateElement[T]() string -> "action"
func (q chan[T]) Element[T]() string -> "element"
func (q chan[[]T]) SliceElement[T]() string -> "slice"
func (m map[string, List[T]]) MapElement[T]() string -> "map"
func (m map[T, string]) MapKey[T notnull]() string -> "key"

func Open[T notnull]() string {
    let lists = chan[List[T]](1)
    let reader in chan[List[T]] = lists
    let actions = chan[Action[T]](1)
    let writer out chan[Action[T]] = actions
    return lists.ListElement[T]() + "|" + lists.ListElement() + "|" + reader.ReadElement() + "|" +
        writer.WriteElement[T]() + "|" + actions.DelegateElement() + "|" + chan[T](1).Element() + "|" +
        chan[[]T](1).SliceElement() + "|" + map[string, List[T]]{}.MapElement() + "|" + map[T, string]{}.MapKey()
}

let lists = chan[List[int32]](1)
let reader in chan[List[int32]] = lists
let actions = chan[Action[int32]](1)
let writer out chan[Action[int32]] = actions
let slices chan[[]int32] = chan[[]int32](1)
Console.WriteLine(Open[int32]())
Console.WriteLine(lists.ListElement() + "|" + reader.ReadElement() + "|" + writer.WriteElement() + "|" +
    actions.DelegateElement() + "|" + chan[int32](1).Element() + "|" + slices.SliceElement() + "|" +
    map[string, List[int32]]{}.MapElement() + "|" + map[int32, string]{}.MapKey())`)
        Assert.Equal(
            "list|list|in|out|action|element|slice|map|key\nlist|in|out|action|element|slice|map|key\n"
                .ReplaceLineEndings(Environment.NewLine),
            output
        )
    }

    @Fact
    func ChannelReceiverOverloadsKeepTheSpecificMatch() {
        let output = CompileAndRun(`package P
import System
import System.Collections.Generic

func (q chan[List[T]]) PreferType[T]() string -> "channel"
func (q T) PreferType[T]() string -> "type"
func (q chan[List[T]]) PreferObject[T]() string -> "channel"
func (q object) PreferObject() string -> "object"
func (q chan[List[int32]]) ClosedType() string -> "channel"
func (q T) ClosedType[T]() string -> "type"
func (q chan[List[int32]]) ClosedObject() string -> "channel"
func (q object) ClosedObject() string -> "object"

func Open[T](q chan[List[T]]) string -> q.PreferType() + "|" + q.PreferObject()

let q chan[List[int32]] = chan[List[int32]](1)
Console.WriteLine(Open[int32](q))
Console.WriteLine(q.ClosedType() + "|" + q.ClosedObject())
Console.WriteLine("fallback".PreferType() + "|" + "fallback".PreferObject())`)
        Assert.Equal("channel|channel\nchannel|channel\ntype|object\n".ReplaceLineEndings(Environment.NewLine), output)
    }

    shared {
        private func CompileAndRun(source string) string {
            let tempDir = Directory.CreateTempSubdirectory("gs_issue773_emit_").FullName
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
                Assert.True(compileExit == 0, "compile failed ($compileExit): $compileOut$compileErr")
                IlVerifier.Verify(outPath)
                let runtimeConfigPath = Path.ChangeExtension(outPath, "runtimeconfig.json")
                File.WriteAllText(runtimeConfigPath, `{
  "runtimeOptions": {
    "tfm": "net10.0",
    "framework": { "name": "Microsoft.NETCore.App", "version": "10.0.0" }
  }
}`)
                let psi = ProcessStartInfo("dotnet", "exec \"" + outPath + "\""){
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false
                }
                using let proc = Process.Start(psi)!!
                let stdout = proc.StandardOutput.ReadToEnd()
                let stderr = proc.StandardError.ReadToEnd()
                proc.WaitForExit()
                if proc.ExitCode != 0 {
                    throw XunitException("exited " + proc.ExitCode.ToString() + `
stdout:
` + stdout + `
stderr:
` + stderr)
                }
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
