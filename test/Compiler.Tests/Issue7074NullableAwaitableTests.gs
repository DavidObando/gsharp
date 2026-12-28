// <copyright file="Issue7074NullableAwaitableTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Core.CodeAnalysis.Symbols
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.IO
import System.Linq
import Xunit

class Issue7074NullableAwaitableTests {
    @Theory
    @InlineData("mlc")
    @InlineData("handles")
    func NullableValueOperandsDoNotBorrowTheUnderlyingAwaiter(mode string) {
        using let metadata = MetadataModel.Override(MetadataModel.Parse(mode))
        using let fixture = NativeSliceLanguageTests.Fixture()
        let pack = ReferenceClosure.RefPackAssemblies().ToArray()
        let contract = Path.Combine(fixture.Directory, "AwaitableContract.dll")
        let library = CSharpCompilation.Create("AwaitableContract", []SyntaxTree{CSharpSyntaxTree.ParseText(`using System.Threading.Tasks;
namespace Contract;
public struct Custom {
    public System.Runtime.CompilerServices.ValueTaskAwaiter GetAwaiter() => default(ValueTask).GetAwaiter();
}
public class Stream {
    public Stream GetAsyncEnumerator() => this;
    public int Current => 0;
    public ValueTask<bool>? MoveNextAsync() => null;
}
public class Resource {
    public ValueTask? DisposeAsync() => null;
}`)}, pack.Select(
            (p string) -> MetadataReference.CreateFromFile(p)
        ), CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary))
        let emitted = library.Emit(contract)
        Assert.True(emitted.Success, string.Join("\n", emitted.Diagnostics))
        let refs = pack.Select((p string) -> "/r:" + p).Append("/r:" + contract).ToArray()
        let (code, log) = fixture.TryCompile(`import System.Threading.Tasks
import System.Runtime.CompilerServices
import Contract
async func A(v ValueTask?) { await v }
async func B[T](v ValueTask[T]?) T -> await v
func C(v ConfiguredValueTaskAwaitable[int32]?) int32 -> await v
let lambda = async func(v ValueTask[int32]?) int32 { return await v }
async func D(v Custom?) { await v }
async func E(v ValueTask[int32]?) async sequence[int32] { yield await v }
async func F(s Stream) { await for x in s {} }
async func G() { await using let r = Resource() }
struct LocalAwaitable {
    public func GetAwaiter() ValueTaskAwaiter -> default(ValueTask).GetAwaiter()
}
async func H(v LocalAwaitable?) { await v }
async func I(v Task[ValueTask[int32]?]) int32 -> await (await v)
`, "Reject", true, refs)
        Assert.NotEqual(0, code)
        for span in[]string{
            "4,36,4,37",
            "5,45,5,46",
            "6,63,6,64",
            "7,67,7,68",
            "8,33,8,34",
            "9,71,9,72",
            "10,41,10,42",
            "11,18,11,23",
            "15,41,15,42",
            "16,56,16,65"
        } {
            Assert.Contains("Reject.gs(" + span + "): error GS0133", log)
        }
        Assert.DoesNotContain("GS9998", log)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "Reject.dll")))
    }

    @Theory
    @InlineData("mlc")
    @InlineData("handles")
    func NullableValueExtensionAndExplicitUnwrapUseTheirOwnAwaiters(mode string) {
        using let metadata = MetadataModel.Override(MetadataModel.Parse(mode))
        using let fixture = NativeSliceLanguageTests.Fixture()
        let pack = ReferenceClosure.RefPackAssemblies().ToArray()
        let refs = pack.Select((p string) -> "/r:" + p).ToArray()
        let app = fixture.Compile(`import System
import System.Threading.Tasks
import System.Runtime.CompilerServices

func (v ValueTask[int32]?) GetAwaiter() ValueTaskAwaiter[int32] -> ValueTask[int32](v?.AsTask()?.Result ?? 42).GetAwaiter()
async func Extended(v ValueTask[int32]?) int32 -> await v
async func Checked(v ValueTask[int32]?) int32 -> await v!!
async func Narrowed(v ValueTask[int32]?) int32 {
    if v != nil { return await v }
    return -1
}
async func Ref(v Task[int32]?) int32 -> await v
async func VoidRef(v Task?) { await v }
Console.Write(await Extended(nil))
Console.Write(await Extended(ValueTask[int32](5)))
Console.Write(await Checked(ValueTask[int32](4)))
Console.Write(await Narrowed(ValueTask[int32](2)))
Console.Write(await Ref(Task.FromResult(7)))
await VoidRef(Task.CompletedTask)
let nilTask Task[int32]? = nil
try { Console.Write(await Ref(nilTask)) } catch (e NullReferenceException) { Console.Write("nil") }
let absent ValueTask[int32]? = nil
Console.Write(absent?.AsTask() == nil)
`, "Accept", true, refs)
        IlVerifier.Verify(app)
        Assert.Equal("425427nilTrue", fixture.Run(app))
    }
}
