// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import GSharp.Core.CodeAnalysis.Symbols
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.IO
import System.Linq
import System.Text.RegularExpressions
import Xunit

/// #6851: like Roslyn CS1612, a struct property setter can't run through a receiver that isn't writable storage
/// (a by-value property, a call result, or a `ref readonly` getter), because the write would land on a temporary.
/// Writable receivers (variables, fields, array elements, `ref` getters, `this` in a struct) keep compiling.
class Issue6851StructSetterReceiverWritabilityTests {
    shared {
        private const Prelude string = `import System
struct S {
    prop Y int32 { get; set; }
}
class B {
    var store S
    var arr []S = []S{S{}}
    prop V S { get; set; }
    prop R ref readonly S { get { return ref store } }
    prop W ref S { get { return ref store } }
    prop this[i int32] ref readonly S { get { return ref arr[i] } }
}
class Holder {
    shared {
        var store S
        prop R ref readonly S { get { return ref store } }
        prop W ref S { get { return ref store } }
        prop V S { get; set; }
        func Unqualified(op int32) {
            switch op {
                case 0 { V.Y = 1 }
                case 1 { V.Y += 1 }
                default { V.Y++ }
            }
        }
    }
}
struct T2 {
    prop Y int32 { get; set; }
    func Bump() int32 {
        this.Y = 1
        Y += 2
        Y++
        return Y
    }
}
func GetS() S -> S{}
`
    }

    @Theory
    @InlineData("b.V.Y = 1", "(4,11,4,12)")
    @InlineData("b.V.Y += 1", "(4,11,4,13)")
    @InlineData("b.V.Y++", "(4,10,4,12)")
    @InlineData("GetS().Y = 1", "(4,14,4,15)")
    @InlineData("GetS().Y += 1", "(4,14,4,16)")
    @InlineData("GetS().Y++", "(4,13,4,15)")
    @InlineData("Holder.V.Y = 1", "(4,16,4,17)")
    @InlineData("Holder.R.Y = 1", "(4,16,4,17)")
    @InlineData("b.R.Y = 1", "(4,11,4,12)")
    @InlineData("b.R.Y += 1", "(4,11,4,13)")
    @InlineData("b.R.Y++", "(4,10,4,12)")
    @InlineData("Holder.R.Y += 1", "(4,16,4,18)")
    @InlineData("Holder.R.Y++", "(4,15,4,17)")
    @InlineData("b[0].Y += 1", "(4,12,4,14)")
    @InlineData("b[0].Y++", "(4,11,4,13)")
    @InlineData("b[0].Y = 1", "(4,12,4,13)")
    func SetterThroughNonWritableReceiver_ReportsGS0499(statement string, location string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(
            Prelude + "func Main() {\n    let b = B()\n    let _ = b\n    " + statement + "\n}\n",
            "nonwritable6851",
            true
        )
        Assert.NotEqual(0, code)
        let line = (Prelude.Split('\n').Length + 3).ToString()
        Assert.Contains(
            location.Replace("(4,", "(" + line + ",").Replace(",4,", "," + line + ",") + ": error GS0499",
            output
        )
        Assert.DoesNotContain("GS0127", output)
    }

    @Fact
    func UnqualifiedStaticPropertySetter_ReportsGS0499() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(Prelude + "func Main() {}\n", "unqualified6851", true)
        Assert.NotEqual(0, code)
        Assert.Contains("(21,30,21,31): error GS0499", output)
        Assert.Contains("(22,30,22,32): error GS0499", output)
        Assert.Contains("(23,30,23,32): error GS0499", output)
    }

    @Fact
    func SetterThroughWritableReceiver_WritesStorage() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = Prelude
            .Replace("V.Y = 1", "let _ = 0")
            .Replace("V.Y += 1", "let _ = 1")
            .Replace("V.Y++", "let _ = 2") +
            `func Main() {
    let b = B()
    b.W.Y = 3
    b.W.Y++
    Console.WriteLine(b.store.Y)
    b.store.Y += 10
    Console.WriteLine(b.W.Y)
    b.arr[0].Y = 5
    Console.WriteLine(b.arr[0].Y)
    Holder.W.Y = 7
    Console.WriteLine(Holder.store.Y)
    var s = S{}
    s.Y = 8
    Console.WriteLine(s.Y)
    var t = T2{}
    Console.WriteLine(t.Bump())
}
`
        let dll = fixture.Compile(source, "writable6851", true)
        Assert.Equal("4\n14\n5\n7\n8\n4\n", fixture.Run(dll))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func IndexerSetterThroughTemporary_IsRejected(explicitReferences bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (_, output) = fixture.TryCompile(`struct S {
    prop this[i int32] int32 { get { return 0 } set { let _ = value } }
    prop this[i int32, j int32] int32 { get { return 0 } set { let _ = value } }
}
class C {
    prop P S { get { return S{} } }
    func Get() S -> S{}
    func Invalid() {
        P[0] = 1
        Get()[0] += 1
        P[0, 0]++
    }
    shared {
        prop SharedP S { get { return S{} } }
        func InvalidStatic() { SharedP[0] = 1 }
    }
}
`, "temporary-indexer", false, fixture.ReferencePackArguments(explicitReferences))
        Assert.Contains("(9,9,9,10): error GS0499", output)
        Assert.Contains("(10,18,10,20): error GS0499", output)
        Assert.Contains("(11,9,11,10): error GS0499", output)
        Assert.Contains("(15,32,15,39): error GS0499", output)
    }

    @Fact
    func GenericReadonlyConstructionAndNullableReferencesKeepTheirWrites() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let exe = fixture.Compile(`import System
import System.Collections.Generic
interface IValue {
    prop this[i int32] int32 { get; set; }
    prop Value int32 { get; set; }
}
class Cell : IValue {
    prop Value int32 { get; set; }
    prop this[i int32] int32 { get { return Value } set { Value = value } }
}
func Write[T IValue](items List[T]) {
    items[0][0] = 5
    Console.WriteLine(items[0].Value)
    items[0].Value = 6
    Console.WriteLine(items[0].Value)
}
func Main() {
    Write(List[Cell]{Cell()})
    let a = []int32{1}
    ArraySegment[int32](a)[0] = 7
    Console.WriteLine(a[0])
    let segment = ArraySegment[int32](a)
    segment[0]++
    Console.WriteLine(a[0])
    var z Cell? = Cell()
    if z != nil {
        z[0] = 5
        Console.WriteLine(z.Value)
    }
}
`, "setter-receiver-controls", true, fixture.ReferencePackArguments(true))
        Assert.Equal("5\n6\n7\n8\n5\n", fixture.Run(exe))
        let (_, log) = fixture.TryCompile(`import System
func Make(a []int32) ArraySegment[int32] -> ArraySegment[int32](a)
func Bad() {
    Make([]int32{1})[0] = 7
}
`, "readonly-call-result", false, fixture.ReferencePackArguments(true))
        Assert.Contains("error GS0499:", log)
    }

    @Fact
    func ValueNullableUnwrapsAndStagedIndexerCopiesRejectSetters() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (_, log) = fixture.TryCompile(`interface ICounter {
    prop P int32 { get; set; }
    prop this[i int32] int32 { get; set; }
}
struct Counter : ICounter {
    var Count int32
    prop P int32 { get { return Count } set { Count = value } }
    prop this[i int32] int32 { get { return Count } set { Count = value } }
}
class Box { let Item Counter? = Counter{} }
func Checks(box Box) {
    var z Counter? = Counter{}
    if z != nil {
        z[0] = 5
        z[0]++
    }
    if let copy = z { copy[0] = 5 }
    if box.Item != nil { box.Item[0] = 5 }
}
func Constrained[T ICounter struct](z T?) {
    if z != nil {
        z.P = 5
        z.P++
        z[0] = 5
        z[0]++
    }
}
`, "nullable-struct-setter", false, fixture.ReferencePackArguments(true))
        Assert.Equal(8, Regex.Matches(log, "error GS0499:").Count)
        for line in[]int32{14, 15, 17, 18, 22, 23, 24, 25} {
            Assert.Matches("nullable-struct-setter.gs\\($line,\\d+,$line,\\d+\\): error GS0499:", log)
        }
        Assert.DoesNotContain("GS9998", log)
    }

    @Fact
    func CompoundIndexerOnReadOnlyVariables_KeepsBehaviorAndNamesTheCopy() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, log) = fixture.TryCompile(`import System
struct Heap {
    var a []int32
    prop this[i int32] int32 { get { return a[i] } set { a[i] = value } }
}
struct Field {
    var n int32
    prop this[i int32] int32 { get { return n } set { n = value } }
}
class Holder {
    let F Field = Field{}
    let G Heap = Heap{a: []int32{1}}
    func Run() {
        this.F[0] += 1
        this.F[0] = 5
        this.G[0] += 1
        this.G[0]++
        Console.WriteLine(F.n)
        Console.WriteLine(G.a[0])
    }
}
func Bump(w Heap) {
    w[0] += 1
    w[0]++
}
func Main() {
    let w = Heap{a: []int32{1}}
    w[0] += 1
    w[0]++
    Bump(w)
    let invoke = () -> { w[0] += 1 }
    invoke()
    Console.WriteLine(w.a[0])
    let boxed object = Heap{a: w.a}
    if boxed is Heap m {
        m[0] += 1
    }
    for x in []Heap{w} {
        x[0]++
    }
    Console.WriteLine(w.a[0])
    let l = Field{}
    l[0] += 1
    l[0]++
    Console.WriteLine(l.n)
    l[0] = 3
    Console.WriteLine(l.n)
    let other object = Field{}
    if other is Field p {
        p[0] += 1
        Console.WriteLine(p.n)
    }
    for item in []Field{Field{}} {
        item[0] += 1
        Console.WriteLine(item.n)
    }
    Holder().Run()
}
`, "let-compound-indexer", true, fixture.ReferencePackArguments(true))
        Assert.True(code == 0, log)
        let dll = Path.Combine(fixture.Directory, "let-compound-indexer.dll")
        IlVerifier.Verify(dll)
        Assert.Equal("6\n8\n0\n3\n0\n1\n0\n3\n", fixture.Run(dll))
        // Issue #7003: these writes reach a copy of the 'let' storage.
        for line in[]int32{14, 15, 43, 44, 50} {
            Assert.Matches("let-compound-indexer.gs\\($line,\\d+,$line,\\d+\\): warning GS0707: .*works on a copy", log)
        }
        Assert.Matches("let-compound-indexer.gs\\(46,\\d+,46,\\d+\\): warning GS0707: .*may update", log)
        Assert.Equal(6, Regex.Matches(log, "warning GS0707:").Count)
    }

    @Fact
    func CompoundIndexerWritesThroughByValueParametersPersist() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, log) = fixture.TryCompile(`import System
import System.Collections.Generic
import System.Threading.Tasks
struct St {
    var b int32
    prop this[i int32] int32 { get { return b } set { b = value } }
    prop this[i int32, j int32] int32 { get { return b } set { b = value } }
}
struct Outer { var Inner St }
interface IStore { prop this[i int32] int32 { get; set; } }
struct Store : IStore {
    var b int32
    prop this[i int32] int32 { get { return b } set { b = value } }
}
func Compound(s St) {
    s[0] = 5
    s[0] += 1
    s[0]++
    s[0, 0] += 1
    Console.WriteLine(s.b)
}
func Nested(o Outer) {
    o.Inner[0] = 5
    o.Inner[0] += 1
    Console.WriteLine(o.Inner.b)
}
func Generic[T IStore](s T) {
    s[0] += 3
    Console.WriteLine(s[0])
}
func Lambda(s St) {
    let add = () -> { s[0] += 4 }
    add()
    add()
    Console.WriteLine(s.b)
}
func Iterate(s St) IEnumerable[int32] {
    s[0] += 2
    yield s.b
    s[0] += 2
    yield s.b
}
func One() Task[int32] -> Task.FromResult(1)
async func Async(s St) {
    s[0] += await One()
    await Task.Yield()
    s[0] += await One()
    Console.WriteLine(s.b)
}
func (s St) Extension() {
    s[0] += 7
    Console.WriteLine(s.b)
}
class Counter {
    var Calls int32
    func Next() int32 {
        Calls++
        return 0
    }
}
func Effects(s St) {
    let counter = Counter()
    s[counter.Next()] += 1
    s[counter.Next()]++
    let outer = () -> {
        let inner = () -> { s[0] += 10 }
        inner()
    }
    outer()
    Console.WriteLine("${s.b} ${counter.Calls}")
}
func Main() {
    var caller = St{}
    Compound(caller)
    Nested(Outer{})
    Generic(Store{})
    Lambda(caller)
    for item in Iterate(caller) { Console.WriteLine(item) }
    Async(caller).Wait()
    caller.Extension()
    Console.WriteLine(caller.b)
    Effects(caller)
    let boxed object = Outer{}
    if boxed is Outer matched {
        matched.Inner[0] += 1
        Console.WriteLine(matched.Inner.b)
    }
}
`, "compound-indexer-variables", true, fixture.ReferencePackArguments(true))
        Assert.True(code == 0, log)
        let dll = Path.Combine(fixture.Directory, "compound-indexer-variables.dll")
        IlVerifier.Verify(dll)
        Assert.Equal("8\n6\n3\n8\n2\n4\n2\n7\n0\n12 2\n0\n", fixture.Run(dll))
        // A pattern variable is 'let' storage, so a nested write keeps its warning (#7003).
        Assert.Contains("Member 'set_Item' changes its receiver. This write works on a copy", log)
        Assert.Equal(1, Regex.Matches(log, "warning GS0707:").Count)
    }

    @Fact
    func SimpleIndexerSetterOnPatternBindingKeepsItsOwnStorage() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let exe = fixture.Compile(`import System
struct Counter {
    var Count int32
    prop this[i int32] int32 { get { return Count } set { Count = value } }
}
func Main() {
    var z Counter? = Counter{}
    if z is Counter selected {
        selected[0] = 7
        Console.WriteLine(selected.Count)
    }
    if z != nil { Console.WriteLine(z.Count) }
}
`, "pattern-struct-indexer", true, fixture.ReferencePackArguments(true))
        IlVerifier.Verify(exe)
        Assert.Equal("7\n0\n", fixture.Run(exe))
    }

    @Theory
    @InlineData("mlc")
    @InlineData("handles")
    func NullableImportedStructAndConstraintSettersRejectTheUnwrappedCopy(mode string) {
        using let metadata = MetadataModel.Override(MetadataModel.Parse(mode))
        using let fixture = NativeSliceLanguageTests.Fixture()
        let pack = ReferenceClosure.RefPackAssemblies().ToArray()
        let library = Path.Combine(fixture.Directory, "ImportedNullableSetter.dll")
        let producer = CSharpCompilation.Create("ImportedNullableSetter", []SyntaxTree{CSharpSyntaxTree.ParseText(`namespace Imported;
public interface IStore { int P { get; set; } }
public struct Slot : IStore {
    public int N;
    public int P { get => N; set => N = value; }
    public int this[int i] { get => N; set => N = value; }
}
`)}, pack.Select(
            (path string) -> MetadataReference.CreateFromFile(path)
        ), CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary))
        let emitted = producer.Emit(library)
        Assert.True(emitted.Success, string.Join("\n", emitted.Diagnostics))
        let (_, log) = fixture.TryCompile(`import Imported
func Direct(input Slot) {
    var z Slot? = input
    if z != nil {
        z.N = 1
        z.N++
        z.P = 1
        z.P++
        z[0] = 1
    }
}
func Constrained[T IStore struct](z T?) {
    if z != nil { z.P = 1 }
}
`, "imported-nullable-setter", false, fixture.ReferencePackArguments(true).Append("/r:" + library).ToArray())
        Assert.True(Regex.Matches(log, "error GS0499:").Count == 6, log)
        for line in[]int32{5, 6, 7, 8, 9, 13} {
            Assert.Matches("imported-nullable-setter.gs\\($line,\\d+,$line,\\d+\\): error GS0499:", log)
        }
    }

    @Fact
    func WarnsForOriginalStorageWritesButNotCopiesOrConstructorCalls() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, log) = fixture.TryCompile(`import System
import System.Collections.Generic
import System.Threading.Tasks
struct Counter {
    var N int32
    var Items [3]int32
    func Bump() { N++ }
    func WriteItem() { Items[1] = 6 }
    func ReadItem() int32 -> Items[1]
    prop this[i int32] int32 {
        get {
            N++
            return N
        }
    }
    async func AsyncCopy() Task {
        await Task.Yield()
        N = 5
    }
    func Iterate() IEnumerable[int32] {
        N = 7
        yield N
    }
    func Channel() {
        let c = chan[int32](1)
        c <- 9
        N = <-c
    }
    func Transitive() { Channel() }
}
class Holder {
    let State Counter
    init() { State.Bump() }
}
data struct Stamp(Value int32) { }
let globalCounter = Counter{}
globalCounter.Bump()
func BumpGlobal() { globalCounter.Bump() }
func Check() {
    let c = Counter{}
    c.AsyncCopy().Wait()
    for item in c.Iterate() { Console.WriteLine(item) }
    c.Transitive()
    Console.WriteLine(c.N)
    c.WriteItem()
    Console.WriteLine(c.ReadItem())
    Console.WriteLine(c[0])
    let stamp = Stamp(1)
    let _ = stamp.Equals(stamp)
    let _ = stamp.ToString()
    let _ = stamp.GetHashCode()
    let _ = c.GetType()
    Console.WriteLine(Holder().State.N)
}
BumpGlobal()
Console.WriteLine(globalCounter.N)
Check()
`, "storage-or-copy", true, fixture.ReferencePackArguments(true))
        Assert.True(code == 0, log)
        Assert.Equal(4, Regex.Matches(log, "warning GS0707:").Count)
        Assert.Equal(2, Regex.Matches(log, "Member 'Bump' changes").Count)
        Assert.Contains("Member 'WriteItem' changes", log)
        Assert.Contains("Member 'get_Item' changes", log)
        Assert.Equal("2\n7\n0\n6\n1\n1\n", fixture.Run("storage-or-copy.dll"))
    }

    @Fact
    func LetReceiver_WarnsWithoutChangingStorage() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`import System
import System.Threading.Tasks
struct Counter : IDisposable, IEquatable[Counter] {
    var N int32
    func Bump() { N++ }
    func Change() { Bump() }
    func Read() int32 -> N
    func Dispose() { Bump() }
    func Equals(other Counter) bool {
        Bump()
        return N == other.N
    }
}
inline struct Wrapper(State Counter) {
    func Change() { State.Change() }
}
async func AsyncCase() Task {
    let c = Counter{}
    await Task.Yield()
    c.Change()
    Console.WriteLine(c.Read())
}
func Main() {
    var wrapper = Wrapper(Counter{})
    wrapper.Change()
    let pair (Item Counter, Tag int32) = (Counter{}, 0)
    pair.Item.Change()
    Console.WriteLine(pair.Item.Read())
    let boxed object = Counter{}
    if boxed is Counter matched {
        matched.Change()
        Console.WriteLine(matched.Read())
    }
    for current in []Counter{Counter{}} {
        current.Change()
        let held = current
        held.Change()
        Console.WriteLine(held.Read())
    }
    let captured = Counter{}
    let invoke = () -> {
        captured.Change()
        Console.WriteLine(captured.Read())
    }
    invoke()
    AsyncCase().GetAwaiter().GetResult()
    using let resource = Counter{}
    resource.Change()
    Console.WriteLine(resource.Read())
    Console.WriteLine(resource.Equals(Counter{}))
    Console.WriteLine(resource.Read())
}
`, "let-mutation", true, fixture.ReferencePackArguments(true))
        Assert.True(code == 0, output)
        Assert.Equal(7, Regex.Matches(output, "warning GS0707: Member 'Change' changes").Count)
        Assert.Contains("(42,18,42,26): warning GS0707", output)
        Assert.DoesNotContain("Member 'Read'", output)
        Assert.DoesNotContain("Member 'Dispose'", output)
        Assert.DoesNotContain("Member 'Equals'", output)
        Assert.Equal("0\n1\n2\n1\n1\n1\nFalse\n2\n", fixture.Run("let-mutation.dll"))
    }

    @Theory
    @InlineData("mlc")
    @InlineData("handles")
    func ImportedReadonlyMembersAndGetters_DoNotWarn(mode string) {
        using let metadata = MetadataModel.Override(MetadataModel.Parse(mode))
        using let fixture = NativeSliceLanguageTests.Fixture()
        let pack = ReferenceClosure.RefPackAssemblies().ToArray()
        let reference = Path.Combine(fixture.Directory, "ImportedReceiver.dll")
        let library = CSharpCompilation.Create("ImportedReceiver", []SyntaxTree{CSharpSyntaxTree.ParseText(`using System;
namespace ImportedApi;
public struct Imported : IEquatable<int>, IEquatable<Imported>, IComparable<Imported> {
    private int n;
    public void Bump() => n++;
    public readonly int Read() => n;
    public int Property { get => n; set => n = value; }
    public int this[int i] { get => n; set => n = value; }
    public override string ToString() => n.ToString();
    public override int GetHashCode() => n;
    public override bool Equals(object? other) => false;
    bool IEquatable<int>.Equals(int value) => value == n;
    public bool Equals(Imported other) => other.n == n;
    public int CompareTo(Imported other) => n.CompareTo(other.n);
    public int Equals(int value) => value;
}`)}, pack.Select(
            (path string) -> MetadataReference.CreateFromFile(path)
        ), CSharpCompilationOptions(
            OutputKind.DynamicallyLinkedLibrary,
            nullableContextOptions: NullableContextOptions.Enable
        ))
        let emitted = library.Emit(reference)
        Assert.True(emitted.Success, string.Join("\n", emitted.Diagnostics))
        let refs = pack.Select(path -> "/r:" + path).Append("/r:" + reference).ToArray()
        let (code, output) = fixture.TryCompile(`import System
import ImportedApi
func Same[T IEquatable[int]](value T) bool {
    let receiver = value
    return receiver.Equals(1)
}
func Main() {
    let x = Imported{}
    let option = StringSplitOptions.RemoveEmptyEntries
    x.Bump()
    Console.WriteLine(x.Read())
    Console.WriteLine(x.Property)
    Console.WriteLine(x[0])
    Console.WriteLine(x.ToString())
    Console.WriteLine(x.GetHashCode())
    Console.WriteLine(x.Equals(cast[object](0)))
    Console.WriteLine(x.Equals(1))
    Console.WriteLine(x.Equals(x))
    Console.WriteLine(x.CompareTo(x))
    Console.WriteLine(Same(x))
    Console.WriteLine(option.HasFlag(StringSplitOptions.RemoveEmptyEntries))
}
`, "imported-mutation", true, refs)
        Assert.True(code == 0, output)
        Assert.Equal(2, Regex.Matches(output, "warning GS0707:").Count)
        Assert.Contains("Member 'Bump' may change", output)
        Assert.Contains("Member 'Equals' may change", output)
        Assert.Equal("1\n1\n1\n1\n1\nFalse\n1\nTrue\n0\nTrue\nTrue\n", fixture.Run("imported-mutation.dll"))
        let (_, errors) = fixture.TryCompile(`import ImportedApi
func Get() Imported -> Imported{}
func Invalid() {
    Get().Property += 1
    Get()[0] = 1
}
`, "imported-temporary", false, refs)
        Assert.Contains("(4,20,4,22): error GS0499", errors)
        Assert.Contains("(5,5,5,10): error GS0499", errors)
    }
}
