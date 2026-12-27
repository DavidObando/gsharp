package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import System.IO
import System.Text
import Xunit

class Issue6953AsyncConditionalCallTests {
    @Fact
    func BorrowedMethodAndPropertyReceiversCannotCrossAwait() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System.Threading.Tasks
interface IBump {
    func Bump(n int32) int32;
}
class Holder[T] {
    private var items []T
    init(value T) { this.items = []T{value} }
    func At() ref T { return ref this.items[0] }
    prop Slot ref T { get { return ref this.items[0] } }
}
async func Run[T IBump](holder Holder[T]) Task[int32] {
    let a = holder.At()?.Bump(await Task.FromResult(2)) ?? -1
    let b = holder.Slot?.Bump(await Task.FromResult(2)) ?? -1
    return a + b
}`, "BorrowedConditionalReceiver", executable: false)
        Assert.NotEqual(0, code)
        Assert.Contains("BorrowedConditionalReceiver.gs(12,26,12,56): error GS0604:", output)
        Assert.Contains("BorrowedConditionalReceiver.gs(13,26,13,56): error GS0604:", output)
    }

    @Fact
    func BorrowedClassReceiversAreReadBeforeSuspending() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Threading.Tasks

class Node {
    var count int32
    func Bump(n int32) int32 {
        this.count += n
        return this.count
    }
}

class Holder[T] {
    private var items []T
    init(value T) { this.items = []T{value} }
    func At() ref T { return ref this.items[0] }
    prop Slot ref T { get { return ref this.items[0] } }
    prop this[index int32] ref T -> this.items[index]
}

async func Arg() Task[int32] {
    Console.Write("a")
    await Task.Yield()
    return 2
}

async func Run() Task {
    let node = Node()
    let known = Holder[Node](node)
    let nullable = Holder[Node?](node)
    let absent = Holder[Node?](nil)
    Console.Write(known.At()?.Bump(await Arg()) ?? -1)
    Console.Write(nullable.Slot?.Bump(await Arg()) ?? -1)
    Console.Write(nullable[0]?.Bump(await Arg()) ?? -1)
    Console.Write(absent.Slot?.Bump(await Arg()) ?? -1)
}
Run().GetAwaiter().GetResult()
`, "BorrowedClassReceiver", executable: true)
        Assert.Equal(Encoding.UTF8.GetBytes("a2a4a6-1"), fixture.RunBytes(program))
    }

    @Fact
    func GenericReceiversPreserveStorageAndShortCircuitAcrossAwait() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let oracle = fixture.CompileCSharpExecutable(CSharpSource, "ConditionalCallOracle")
        let expected = Encoding.UTF8.GetBytes("a2:2|iabb17:17|iabb12:10|i-1:-1|a2:2|a2:2|a2:2|a6:10")
        let actual = fixture.Compile(GSharpSource, "ConditionalCall", executable: true)
        File.Copy(
            Path.ChangeExtension(actual, ".runtimeconfig.json"),
            Path.ChangeExtension(oracle, ".runtimeconfig.json")
        )
        Assert.Equal(expected, fixture.RunBytes(oracle))
        Assert.Equal(expected, fixture.RunBytes(actual))
    }

    shared {
        private const GSharpSource string = `import System
import System.Threading.Tasks

interface ICounter {
    func Bump(n int32) int32;
    func BumpBy(a int32, b int32) int32;
    func Read() int32;
}

struct Counter : ICounter {
    public var Count int32
    public func Bump(n int32) int32 {
        this.Count += n
        return this.Count
    }
    public func BumpBy(a int32, b int32) int32 -> this.Bump(a + b)
    public func Read() int32 -> this.Count
}

class RefCounter : ICounter {
    var count int32
    init(count int32) { this.count = count }
    public func Bump(n int32) int32 {
        this.count += n
        return this.count
    }
    public func BumpBy(a int32, b int32) int32 -> this.Bump(a + b)
    public func Read() int32 -> this.count
}

struct Holder[T] { public var Item T }

async func Arg(mark string, n int32) Task[int32] {
    Console.Write(mark)
    await Task.Yield()
    return n
}

func Index() int32 {
    Console.Write("i")
    return 0
}

func Replace[T](items []T, replacement T) int32 {
    Console.Write("b")
    items[0] = replacement
    return 3
}

async func Local[T ICounter](initial T) Task[string] {
    var value = initial
    let bumped = value?.Bump(await Arg("a", 2)) ?? -1
    return bumped.ToString() + ":" + value.Read().ToString()
}

async func Element[T ICounter](items []T, replacement T) ValueTask[string] {
    let bumped = items[Index()]?.BumpBy(await Arg("a", 4), await Arg("b", Replace(items, replacement))) ?? -1
    return bumped.ToString() + ":" + (items[0]?.Read() ?? -1).ToString()
}

async func Plain[T ICounter](initial T) Task[string] {
    var value = initial
    let bumped = value.Bump(await Arg("a", 2))
    return bumped.ToString() + ":" + value.Read().ToString()
}

async func Parameter[T ICounter](value T) Task[string] {
    let bumped = value?.Bump(await Arg("a", 2)) ?? -1
    return bumped.ToString() + ":" + value.Read().ToString()
}

async func NestedField[T ICounter](holder Holder[T]) Task[string] {
    let bumped = holder.Item?.Bump(await Arg("a", 2)) ?? -1
    return bumped.ToString() + ":" + holder.Item.Read().ToString()
}

async func ClassLocal[T ICounter class](initial T, replacement T) Task[string] {
    var value T? = initial
    let replace = () -> {
        value = replacement
        return 2
    }
    let bumped = value?.Bump(await Arg("a", replace())) ?? -1
    return bumped.ToString() + ":" + (value?.Read() ?? -1).ToString()
}

Console.Write(Local(default(Counter)).GetAwaiter().GetResult() + "|")
Console.Write(Element([]Counter{default(Counter)}, Counter{Count: 10}).AsTask().GetAwaiter().GetResult() + "|")
Console.Write(Element([]RefCounter{RefCounter(5)}, RefCounter(10)).AsTask().GetAwaiter().GetResult() + "|")
Console.Write(Element([]RefCounter{default(RefCounter)}, RefCounter(10)).AsTask().GetAwaiter().GetResult() + "|")
Console.Write(Plain(default(Counter)).GetAwaiter().GetResult() + "|")
Console.Write(Parameter(default(Counter)).GetAwaiter().GetResult() + "|")
Console.Write(NestedField(Holder[Counter]{Item: default(Counter)}).GetAwaiter().GetResult() + "|")
Console.Write(ClassLocal(RefCounter(4), RefCounter(10)).GetAwaiter().GetResult())
`

        private const CSharpSource string = `using System;
using System.Threading.Tasks;

Console.Write(await Local(new Counter()) + "|");
Console.Write(await Element(new[] {new Counter()}, new Counter(10)) + "|");
Console.Write(await Element(new[] {new RefCounter(5)}, new RefCounter(10)) + "|");
Console.Write(await Element(new RefCounter[] {null!}, new RefCounter(10)) + "|");
Console.Write(await Plain(new Counter()) + "|");
Console.Write(await Parameter(new Counter()) + "|");
Console.Write(await NestedField(new Holder<Counter>(default(Counter))) + "|");
Console.Write(await ClassLocal(new RefCounter(4), new RefCounter(10)));

static async Task<int> Arg(string mark, int n) {
    Console.Write(mark);
    await Task.Yield();
    return n;
}

static int Index() {
    Console.Write("i");
    return 0;
}

static int Replace<T>(T[] items, T replacement) {
    Console.Write("b");
    items[0] = replacement;
    return 3;
}

static async Task<string> Local<T>(T initial) where T : ICounter {
    var value = initial;
    var bumped = value?.Bump(await Arg("a", 2)) ?? -1;
    return $"{bumped}:{value!.Read()}";
}

static async ValueTask<string> Element<T>(T[] items, T replacement) where T : ICounter {
    var bumped = items[Index()]?.BumpBy(await Arg("a", 4), await Arg("b", Replace(items, replacement))) ?? -1;
    return $"{bumped}:{items[0]?.Read() ?? -1}";
}

static async Task<string> Plain<T>(T initial) where T : ICounter {
    var value = initial;
    var bumped = value.Bump(await Arg("a", 2));
    return $"{bumped}:{value.Read()}";
}

static async Task<string> Parameter<T>(T value) where T : ICounter {
    var bumped = value?.Bump(await Arg("a", 2)) ?? -1;
    return $"{bumped}:{value!.Read()}";
}

static async Task<string> NestedField<T>(Holder<T> holder) where T : ICounter {
    var bumped = holder.Item?.Bump(await Arg("a", 2)) ?? -1;
    return $"{bumped}:{holder.Item!.Read()}";
}

static async Task<string> ClassLocal<T>(T initial, T replacement) where T : class, ICounter {
    T? value = initial;
    int ReplaceValue() {
        value = replacement;
        return 2;
    }
    var bumped = value?.Bump(await Arg("a", ReplaceValue())) ?? -1;
    return $"{bumped}:{value?.Read() ?? -1}";
}

interface ICounter {
    int Bump(int n);
    int BumpBy(int a, int b);
    int Read();
}

struct Counter(int count) : ICounter {
    public int Bump(int n) => count += n;
    public int BumpBy(int a, int b) => Bump(a + b);
    public int Read() => count;
}

class RefCounter(int count) : ICounter {
    public int Bump(int n) => count += n;
    public int BumpBy(int a, int b) => Bump(a + b);
    public int Read() => count;
}

struct Holder<T>(T item) {
    public T Item = item;
}
`
    }
}
