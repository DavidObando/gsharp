package GSharp.Compiler.Tests

import GSharp.Tests
import System
import System.IO
import System.Linq
import System.Text
import System.Text.RegularExpressions
import Xunit

/// Issue #4321: invariant generic containers and magic collections must not
/// convert between `C[T]` and `C[T?]` in either direction, while sound
/// declaration-site variance (`out T` widening, `in T` contravariance) and
/// ADR-0186 `C[T!] -> C[T?]` widening remain accepted.
open class Issue4321GenericContainerNullabilityInvarianceTests {
    @Theory
    @MemberData("RejectedCases")
    func InvariantAndNarrowingContainerConversions_AreRejectedByDriver(
        name string,
        body string,
        expectedId string,
        expectedSnippet string
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = HostRuntime.Assemblies()
        let contract = fixture.CompileCSharp(ContractSource, "Contract4321")
        let source = BuildSource(body)
        let (code, output) = fixture.TryCompile(
            source,
            "Rejected4321_" + name,
            executable: false,
            []string{"/r:" + contract}.Concat(runtimeReferences.Select((path string) -> "/r:" + path)).ToArray()
        )
        Assert.NotEqual(0, code)
        let matches = Regex.Matches(output, `Rejected4321_[^\(]+\((\d+),(\d+),(\d+),(\d+)\): error (GS\d+):`)
        Assert.NotEmpty(matches)
        let match = Assert.Single(matches)
        Assert.Equal(expectedId, match.Groups[5].Value)
        let line = int32.Parse(match.Groups[1].Value)
        let startCol = int32.Parse(match.Groups[2].Value)
        let endLine = int32.Parse(match.Groups[3].Value)
        let endCol = int32.Parse(match.Groups[4].Value)
        Assert.Equal(line, endLine)
        let lines = source.Split('\n')
        let actualSnippet = lines[line - 1].Substring(startCol - 1, endCol - startCol)
        Assert.Equal(expectedSnippet, actualSnippet)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "Rejected4321_" + name + ".dll")))
    }

    @Fact
    func SoundVariancePlatformWideningAndControls_CompileVerifyAndExecute() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = HostRuntime.Assemblies()
        let contract = fixture.CompileCSharp(ContractSource, "Contract4321")
        const source = `import System
import System.Collections.Generic
import System.Linq
import Contract4321

class NullableComparer : IComparer[string?] {
    func Compare(x string?, y string?) int32 -> string.CompareOrdinal(x, y)
}

class ObjectNullableComparer : IComparer[object?] {
    func Compare(x object?, y object?) int32 -> 0
}

func MakeSeq() sequence[string] {
    yield "s1"
}

func Main() {
    let xs = List[string]{ "a", "b" }
    let covEnum IEnumerable[string?] = xs
    let covRo IReadOnlyList[string?] = xs
    let ys = List[string?]{ "c", nil }
    let covObj IEnumerable[object?] = ys
    let sl = []string{ "d", "e" }
    let slEnum IEnumerable[string?] = sl
    let seq1 sequence[string] = MakeSeq()
    let seq2 sequence[string?] = seq1
    let seqEnum IEnumerable[string?] = seq1
    let cmp IComparer[string] = NullableComparer()
    let cmpObj IComparer[string] = ObjectNullableComparer()
    let nested = List[IEnumerable[string]]{ xs }
    let covNested IEnumerable[IEnumerable[string?]] = nested
    let joined = string.Join(",", sl)
    let obList List[string?] = Ob.Strings()
    let objEnum IEnumerable[object] = xs
    let downcastEnum IEnumerable[string] = cast[IEnumerable[string]](objEnum)
    let optList List[string?]? = ys
    let nonNullOptList List[string?] = cast[List[string?]](optList)
    let keyed = xs.ToDictionary((s string) -> s, StringComparer.Ordinal)
    Console.Write(covEnum.Count().ToString() + "|")
    Console.Write(covRo.Count.ToString() + "|")
    Console.Write(covObj.Count().ToString() + "|")
    Console.Write(slEnum.Count().ToString() + "|")
    Console.Write(seq2.Count().ToString() + "|")
    Console.Write(seqEnum.Count().ToString() + "|")
    Console.Write(cmp.Compare("a", "a").ToString() + "|")
    Console.Write(cmpObj.Compare("a", "b").ToString() + "|")
    Console.Write(covNested.Count().ToString() + "|")
    Console.Write(joined + "|")
    Console.Write(obList.Count.ToString() + "|")
    Console.Write(downcastEnum.Count().ToString() + "|")
    Console.Write(nonNullOptList.Count.ToString() + "|")
    Console.Write(keyed.Count.ToString())
}`
        let dll = fixture.Compile(
            source,
            "Controls4321",
            executable: true,
            []string{"/r:" + contract}.Concat(runtimeReferences.Select((path string) -> "/r:" + path)).ToArray()
        )
        IlVerifier.Verify(dll, runtimeReferences.Concat([]string{contract}))
        Assert.Equal(Encoding.UTF8.GetBytes("2|2|2|2|1|1|0|0|1|d,e|2|2|2|2"), fixture.RunBytes(dll))
    }

    @Fact
    func AsyncDelegateAndEvent_ReifyNullableTaskReturn_VerifyAndExecute() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = HostRuntime.Assemblies()
        let refArgs = runtimeReferences.Select((path string) -> "/r:" + path).ToArray()
        const source = `import System
import System.Threading.Tasks

class Host {
    event BrowseRequested Func[string, Task[string?]]

    async func RunAsync() string {
        let a = await InvokeDownload((url string?) -> DownloadAsync(url))
        let handler = BrowseRequested
        let b = if handler != nil {
            await handler("dir")
        } else {
            default(string?)
        }
        let c = await InvokeSliceNullable((xs []int32?) -> FormatIntsAsync(xs))
        let d = await InvokeAsyncNullableParam(
            async (x int32?) -> {
                await Task.Yield()
                return (x ?? 0) + 1
            }
        )
        return "$a|${b ?? "nil"}|${c ?? "nil"}|$d"
    }

    async func InvokeDownload(downloadFunc async (string?) -> []?uint8) string {
        let empty = await downloadFunc(nil)
        let data = await downloadFunc("hit")
        let first = if empty == nil { "nil" } else { empty.Length.ToString() }
        let second = if data == nil { "nil" } else { data.Length.ToString() }
        return "$first|$second"
    }

    async func DownloadAsync(url string?) []?uint8 {
        await Task.Yield()
        return if url == nil { default([]?uint8) } else { []uint8{ 1, 2 } }
    }

    async func InvokeSliceNullable(formatter Func[[]int32?, Task[string?]]) string? {
        return await formatter([]int32?{ 7, nil, 9 })
    }

    async func FormatIntsAsync(xs []int32?) string? {
        await Task.Yield()
        let sum = (xs[0] ?? 0) + (xs[1] ?? 0) + (xs[2] ?? 0)
        return sum.ToString()
    }

    async func InvokeAsyncNullableParam(compute (int32?) -> Task[int32]) int32 {
        let first = await compute(nil)
        let second = await compute(4)
        return first + second
    }

    async func BrowseAsync(title string) string? {
        await Task.Yield()
        return if title == "empty" { default(string?) } else { "ok" }
    }

    func Wire() {
        BrowseRequested += BrowseAsync
    }

    func Unwire() {
        BrowseRequested -= BrowseAsync
    }
}

func Main() {
    let host = Host()
    let before = host.RunAsync().GetAwaiter().GetResult()
    host.Wire()
    let after = host.RunAsync().GetAwaiter().GetResult()
    host.Unwire()
    let unwired = host.RunAsync().GetAwaiter().GetResult()
    Console.Write("$before|$after|$unwired")
}`
        let dll = fixture.Compile(source, "ReifiedAsyncDelegate6386", executable: true, refArgs)
        IlVerifier.Verify(dll, runtimeReferences)
        Assert.Equal(Encoding.UTF8.GetBytes("nil|2|nil|16|6|nil|2|ok|16|6|nil|2|nil|16|6"), fixture.RunBytes(dll))
    }

    @Fact
    func SwitchTupleNameMerge_DropsCrossPositionDuplicateNames() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = HostRuntime.Assemblies()
        let refArgs = runtimeReferences.Select((path string) -> "/r:" + path).ToArray()
        const validSource = `import System
func Pick(k int32) {
    let v = switch k {
        case 0: (x: 1, 2)
        case 1: (3, x: 4)
        default: (5, 6)
    }
    Console.Write("${v.Item1},${v.Item2}")
}
Pick(0)
Console.Write("|")
Pick(1)
Console.Write("|")
Pick(2)
`
        let dll = fixture.Compile(validSource, "TupleMergeOk4321", executable: true, refArgs)
        IlVerifier.Verify(dll, runtimeReferences)
        Assert.Equal(Encoding.UTF8.GetBytes("1,2|3,4|5,6"), fixture.RunBytes(dll))

        const rejectedSource = `func Pick(k int32) {
    let v = switch k {
        case 0: (x: 1, 2)
        case 1: (3, x: 4)
        default: (5, 6)
    }
    let bad = v.x
}
`
        let (code, output) = fixture.TryCompile(rejectedSource, "TupleMergeReject4321", executable: false, refArgs)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0158", output, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("widen", "func Widen[T](pair (int32, T)) System.ValueTuple[int64, T] -> pair", "pair")
    @InlineData("platform-check", "func Narrow[T](v T) System.ValueTuple[string, T] -> Ob.ObPair(v)", "Ob.ObPair(v)")
    @InlineData(
        "nested-annotated-tuple-narrowing",
        "func Leak[T](v T) System.ValueTuple[(string, int32), string?, T] -> (Sinks.Rows()[0], \"ok\", v)",
        "Sinks.Rows()[0]"
    )
    @InlineData(
        "long-annotated-tuple-narrowing",
        "func LeakLong[T](v T) System.ValueTuple[(int32, int32, int32, int32, int32, int32, int32, string), T] -> (Sinks.LongRows()[0], v)",
        "Sinks.LongRows()[0]"
    )
    func UnsupportedTupleToImportedValueTupleShortcuts_AreRejected(name string, decl string, expectedSnippet string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = HostRuntime.Assemblies()
        let contract = fixture.CompileCSharp(ContractSource, "Contract4321")
        let source = "import System\nimport Contract4321\n" + decl + "\n"
        let (code, output) = fixture.TryCompile(
            source,
            "TupleShortcut4321_" + name,
            executable: false,
            []string{"/r:" + contract}.Concat(runtimeReferences.Select((path string) -> "/r:" + path)).ToArray()
        )
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0155:", output, StringComparison.Ordinal)
        Assert.Contains(expectedSnippet, output, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
    }

    @Fact
    func ValidCheckedCastsAsAndMatchingTupleControls_CompileVerifyAndRun() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = HostRuntime.Assemblies()
        let contract = fixture.CompileCSharp(ContractSource, "Contract4321")
        let source = `import System
import System.Collections.Generic
import Contract4321

open class BaseControl {}
class DerivedControl : BaseControl {}
interface IOutControl[out T] {}
class OutStringControl : IOutControl[string] {}
interface IExtendedComparerControl[in T] : IComparer[T] {}
class MutableConsumerControl[T] : IExtendedComparerControl[T] {
    var Last T
    init(last T) { this.Last = last }
    func Compare(x T, y T) int32 -> 0
}
class NonNullComparerControl : IComparer[string] {
    func Compare(x string, y string) int32 -> 0
}

func KeepNested[T](v T) System.ValueTuple[(string?, int32), string?, T] -> (Sinks.Rows()[0], "ok", v)
func KeepLong[T](
    v T
) System.ValueTuple[(int32, int32, int32, int32, int32, int32, int32, string?), T] -> (Sinks.LongRows()[0], v)
func CastGenericAs[T class, U class](value T?) U? -> value as U
func RecoverStruct[T struct](view IComparer[T]) MutableConsumerControl[T] -> cast[MutableConsumerControl[T]](view)
func RecoverStructAs[T struct](view IComparer[T]) MutableConsumerControl[T]? -> view as MutableConsumerControl[T]
func RecoverUnmanaged[T unmanaged](view IComparer[T]) MutableConsumerControl[T] -> cast[MutableConsumerControl[T]](view)
func RecoverUnmanagedAs[T unmanaged](view IComparer[T]) MutableConsumerControl[T]? -> view as MutableConsumerControl[T]

func Main() {
    let xs = List[string]{"hi"}
    let ys = List[string?]{nil, "yo"}
    let objSeqNonNull IEnumerable[object] = xs
    let objSeqNullable IEnumerable[object?] = ys
    let downList = cast[List[string]](objSeqNonNull)
    let downEnum = cast[IEnumerable[string]](objSeqNonNull)
    let downNullableEnum = cast[IEnumerable[string?]](objSeqNullable)
    let asSame = xs as List[string]
    let asUp = xs as IEnumerable[string?]
    let asDown = objSeqNonNull as List[string]
    let asNullableEnum = objSeqNullable as IEnumerable[string?]
    let boxed object = xs
    let fromObject = boxed as List[string]
    let nullList List[string]? = nil
    let asNull = nullList as List[string]
    let b BaseControl = DerivedControl()
    let asDerived = b as DerivedControl
    let genericHit = CastGenericAs[BaseControl, DerivedControl](b)
    let outObj IOutControl[object] = OutStringControl()
    let outStr = cast[IOutControl[string]](outObj)
    let covSrc IEnumerable[string] = xs
    let asCovSame = covSrc as IEnumerable[string?]
    let cmpNullable IComparer[string?] = StringComparer.Ordinal
    let asContraSame = cmpNullable as IComparer[string]
    let arrStr = []string{"ok"}
    let arrObj = cast[[]object](arrStr)
    let arrStrN = []string?{nil}
    let arrObjN = cast[[]object?](arrStrN)
    let arrList = []List[string]{xs}
    let arrEnum = cast[[]IEnumerable[string]](arrList)
    let covNullableFromList IEnumerable[string?] = xs
    let roFromCovList = cast[IReadOnlyList[string?]](covNullableFromList)
    let roAsCovList = covNullableFromList as IReadOnlyList[string?]
    let covNullableFromArr IEnumerable[string?] = arrStr
    let roFromCovArr = cast[IReadOnlyList[string?]](covNullableFromArr)
    let roAsCovArr = covNullableFromArr as IReadOnlyList[string?]
    let covNonNullArr IEnumerable[string] = arrStr
    let listFromNonNullCov = cast[List[string]](covSrc)
    let arrFromNonNullCov = cast[[]string](covNonNullArr)
    let listAsNonNullCov = covSrc as List[string]
    let arrAsNonNullCov = covNonNullArr as []string
    let invList IList[string?] = ys
    let invListBack = cast[List[string?]](invList)
    let invListAsBack = invList as List[string?]
    let invArr IList[string?] = arrStrN
    let invArrBack = cast[[]string?](invArr)
    let invArrAsBack = invArr as []string?
    let mutConsumerNullable = MutableConsumerControl[string?](nil)
    let contraNonNullView IComparer[string] = mutConsumerNullable
    let extCmpCast = cast[IExtendedComparerControl[string]](contraNonNullView)
    let extCmpAs = contraNonNullView as IExtendedComparerControl[string]
    let contraNullableView IComparer[string?] = mutConsumerNullable
    let mutConsumerBack = cast[MutableConsumerControl[string?]](contraNullableView)
    let mutConsumerAsBack = contraNullableView as MutableConsumerControl[string?]
    let concreteCmp = NonNullComparerControl()
    let concreteCmpView IComparer[string] = concreteCmp
    let concreteCmpBack = cast[NonNullComparerControl](concreteCmpView)
    let concreteCmpAsBack = concreteCmpView as NonNullComparerControl
    let intListN = List[int32?]{nil, 7}
    let intSeqN IEnumerable[int32?] = intListN
    let intListBack = cast[List[int32?]](intSeqN)
    let intCmp = MutableConsumerControl[int32](5)
    let intCmpView IComparer[int32] = intCmp
    let intCmpBack = cast[MutableConsumerControl[int32]](intCmpView)
    let structBack = RecoverStruct[int32](intCmpView)
    let structAsBack = RecoverStructAs[int32](intCmpView)
    let unmanagedBack = RecoverUnmanaged[int32](intCmpView)
    let unmanagedAsBack = RecoverUnmanagedAs[int32](intCmpView)
    let mixed = MixedConsumer[string, int32]()
    mixed.Add("ok")
    let mixedView IEnumerable[string?] = mixed
    let safeMixedCast = cast[IMixed[string?, int32]](mixedView)
    let safeMixedAs = mixedView as IMixed[string?, int32]
    let nestedRoList = List[IReadOnlyList[string]]{xs}
    let nestedRoView IEnumerable[IEnumerable[string?]] = nestedRoList
    let nestedRoBack = cast[IReadOnlyList[IReadOnlyList[string?]]](nestedRoView)
    let nestedRoAsBack = nestedRoView as IReadOnlyList[IReadOnlyList[string?]]
    let nestedInvSrc = List[IEnumerable[string?]]{ys}
    let nestedInvView IList[IEnumerable[string?]] = nestedInvSrc
    let nestedInvBack = cast[List[IEnumerable[string?]]](nestedInvView)
    let nestedInvAsBack = nestedInvView as List[IEnumerable[string?]]
    let nestedCmpList = List[IComparer[string?]]{StringComparer.Ordinal}
    let nestedCmpView IEnumerable[IComparer[string]] = nestedCmpList
    let nestedCmpRoBack = cast[IReadOnlyList[IComparer[string]]](nestedCmpView)
    let nestedCmpRoAsBack = nestedCmpView as IReadOnlyList[IComparer[string]]
    let readers = Readers[string]()
    readers.Add(() -> "ok")
    let readersView IEnumerable[() -> string?] = readers
    let safeReadersCast = cast[IReaders[string?]](readersView)
    let safeReadersAs = readersView as IReaders[string?]
    let kept = KeepNested(7)
    let keptLong = KeepLong(9)
    Console.WriteLine(
        "${downList[0]}:${downEnum.GetEnumerator().MoveNext()}:${downNullableEnum.GetEnumerator().MoveNext()}:${asSame != nil}:${asUp != nil}:${asDown != nil}:${asNullableEnum != nil}:${fromObject != nil}:${asNull == nil}:${asDerived != nil}:${genericHit != nil}:${outStr != nil}:${object.ReferenceEquals(asCovSame, covSrc)}:${object.ReferenceEquals(asContraSame, cmpNullable)}:${object.ReferenceEquals(arrObj, arrStr)}:${object.ReferenceEquals(arrObjN, arrStrN)}:${object.ReferenceEquals(arrEnum, arrList)}:${kept.Item1.Item1 == nil}:${kept.Item1.Item2}:${kept.Item3}:${keptLong.Item1.Item8 == nil}:${keptLong.Item2}:${object.ReferenceEquals(roFromCovList, xs)}:${object.ReferenceEquals(roAsCovList, xs)}:${object.ReferenceEquals(roFromCovArr, arrStr)}:${object.ReferenceEquals(roAsCovArr, arrStr)}:${object.ReferenceEquals(listFromNonNullCov, xs)}:${object.ReferenceEquals(arrFromNonNullCov, arrStr)}:${object.ReferenceEquals(listAsNonNullCov, xs)}:${object.ReferenceEquals(arrAsNonNullCov, arrStr)}:${object.ReferenceEquals(invListBack, ys)}:${object.ReferenceEquals(invListAsBack, ys)}:${object.ReferenceEquals(invArrBack, arrStrN)}:${object.ReferenceEquals(invArrAsBack, arrStrN)}:${object.ReferenceEquals(extCmpCast, mutConsumerNullable)}:${object.ReferenceEquals(extCmpAs, mutConsumerNullable)}:${object.ReferenceEquals(mutConsumerBack, mutConsumerNullable)}:${object.ReferenceEquals(mutConsumerAsBack, mutConsumerNullable)}:${object.ReferenceEquals(concreteCmpBack, concreteCmp)}:${object.ReferenceEquals(concreteCmpAsBack, concreteCmp)}:${object.ReferenceEquals(intListBack, intListN)}:${object.ReferenceEquals(intCmpBack, intCmp)}:${object.ReferenceEquals(structBack, intCmp)}:${object.ReferenceEquals(structAsBack, intCmp)}:${object.ReferenceEquals(unmanagedBack, intCmp)}:${object.ReferenceEquals(unmanagedAsBack, intCmp)}:${object.ReferenceEquals(safeMixedCast, mixed)}:${object.ReferenceEquals(safeMixedAs, mixed)}:${object.ReferenceEquals(nestedRoBack, nestedRoList)}:${object.ReferenceEquals(nestedRoAsBack, nestedRoList)}:${object.ReferenceEquals(nestedInvBack, nestedInvSrc)}:${object.ReferenceEquals(nestedInvAsBack, nestedInvSrc)}:${object.ReferenceEquals(nestedCmpRoBack, nestedCmpList)}:${object.ReferenceEquals(nestedCmpRoAsBack, nestedCmpList)}:${object.ReferenceEquals(safeReadersCast, readers)}:${object.ReferenceEquals(safeReadersAs, readers)}"
    )
}
`
        let dll = fixture.Compile(
            source,
            "ValidCastAsTupleControls4321",
            executable: true,
            []string{"/r:" + contract}.Concat(runtimeReferences.Select((path string) -> "/r:" + path)).ToArray()
        )
        IlVerifier.Verify(dll, runtimeReferences.Concat([]string{contract}))
        Assert.Equal(
            Encoding.UTF8.GetBytes(
                "hi:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:1:7:True:9:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True:True" +
                    Environment.NewLine
            ),
            fixture.RunBytes(dll)
        )
    }

    @Fact
    func NestedInnerNullabilityMismatch_FormatsDistinctTypesInDiagnostic() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = HostRuntime.Assemblies()
        let contract = fixture.CompileCSharp(ContractSource, "Contract4321")
        const source = `import System.Collections.Generic
import Contract4321

func Probe() {
    let badArr []List[string] = Sinks.NullableListArray()
    let pair = (Sinks.NullableList(), 1)
    let badTuple (List[string], int32) = pair
}
`
        let (code, output) = fixture.TryCompile(
            source,
            "DistinctNestedDiag4321",
            executable: false,
            []string{"/r:" + contract}.Concat(runtimeReferences.Select((path string) -> "/r:" + path)).ToArray()
        )
        Assert.NotEqual(0, code)
        Assert.Contains(
            "Cannot convert type '[]System.Collections.Generic.List[string?]' to '[]System.Collections.Generic.List[string]'",
            output,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "Cannot convert type '(System.Collections.Generic.List[string?], int32)' to '(System.Collections.Generic.List[string], int32)'",
            output,
            StringComparison.Ordinal
        )
    }

    @Theory
    @InlineData(
        "open-ref-comparer-cast",
        "func Recover[T class](view IComparer[T]) MutableConsumer[T] -> cast[MutableConsumer[T]](view)",
        "GS0155",
        "view"
    )
    @InlineData(
        "open-unconstrained-comparer-cast",
        "func Recover[T](view IComparer[T]) MutableConsumer[T] -> cast[MutableConsumer[T]](view)",
        "GS0155",
        "view"
    )
    @InlineData(
        "open-ref-comparer-as",
        "func Recover[T class](view IComparer[T]) MutableConsumer[T]? -> view as MutableConsumer[T]",
        "GS0637",
        "view as MutableConsumer[T]"
    )
    func OpenGenericNonValueContravariantDowncasts_AreRejectedByDriver(
        name string,
        declaration string,
        expectedId string,
        expectedSnippet string
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = HostRuntime.Assemblies()
        let source = `import System
import System.Collections.Generic

class MutableConsumer[T] : IComparer[T] {
    var Last T
    init(last T) { this.Last = last }
    func Compare(x T, y T) int32 -> 0
}

` + declaration + "\n"
        let (code, output) = fixture.TryCompile(
            source,
            "Rejected4321Open_" + name,
            executable: false,
            runtimeReferences.Select((path string) -> "/r:" + path).ToArray()
        )
        Assert.NotEqual(0, code)
        let matches = Regex.Matches(output, `Rejected4321Open_[^\(]+\((\d+),(\d+),(\d+),(\d+)\): error (GS\d+):`)
        Assert.NotEmpty(matches)
        let match = Assert.Single(matches)
        Assert.Equal(expectedId, match.Groups[5].Value)
        let line = int32.Parse(match.Groups[1].Value)
        let startCol = int32.Parse(match.Groups[2].Value)
        let endLine = int32.Parse(match.Groups[3].Value)
        let endCol = int32.Parse(match.Groups[4].Value)
        Assert.Equal(line, endLine)
        let lines = source.Split('\n')
        let actualSnippet = lines[line - 1].Substring(startCol - 1, endCol - startCol)
        Assert.Equal(expectedSnippet, actualSnippet)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "Rejected4321Open_" + name + ".dll")))
    }

    /// PR #6265 review (PRRT_kwDOCzQNb869uJUu, PRRT_kwDOCzQNb869uJVU): closed generic
    /// receivers preserve fixed nullable base/interface arguments during hierarchy
    /// projection (`Rows<T> : List<string?>`, `FixedInterfaceRows<T> : IEnumerable<string?>`),
    /// and disambiguating multi-interface projections preserves exact bounds while
    /// validating variance against remaining inference bounds (`Hold(List[string], DualNullableComparer)`).
    @Fact
    func ClosedGenericHierarchyNullableProjectionAndMixedVarianceInference_CompileVerifyAndRejectInvalid() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = HostRuntime.Assemblies()
        const inferenceContract = `#nullable enable
using System;
using System.Collections;
using System.Collections.Generic;

namespace Inference4321
{
    public sealed class Rows<T> : List<string?> { }

    public sealed class NullableItems<T> : List<T?> { }

    public sealed class FixedInterfaceRows<T> : IEnumerable<string?>
    {
        private readonly string?[] _items = new string?[] { "iface", null };
        public IEnumerator<string?> GetEnumerator() => ((IEnumerable<string?>)_items).GetEnumerator();
        IEnumerator IEnumerable.GetEnumerator() => _items.GetEnumerator();
    }

    public sealed class DualNullableComparer : IComparer<string?>, IComparer<int>
    {
        public int Compare(string? x, string? y) => string.CompareOrdinal(x, y);
        public int Compare(int x, int y) => x.CompareTo(y);
    }

    public sealed class DualNonNullComparer : IComparer<string>, IComparer<int>
    {
        public int Compare(string? x, string? y) => string.CompareOrdinal(x, y);
        public int Compare(int x, int y) => x.CompareTo(y);
    }

    public sealed class DualNullableSeq : IEnumerable<string?>, IEnumerable<int>
    {
        private readonly string?[] _s = new string?[] { "seq", null };
        private readonly int[] _n = new int[] { 1 };
        public IEnumerator<string?> GetEnumerator() => ((IEnumerable<string?>)_s).GetEnumerator();
        IEnumerator<int> IEnumerable<int>.GetEnumerator() => ((IEnumerable<int>)_n).GetEnumerator();
        IEnumerator IEnumerable.GetEnumerator() => _s.GetEnumerator();
    }

    public sealed class DualNonNullSeq : IEnumerable<string>, IEnumerable<int>
    {
        private readonly string[] _s = new string[] { "seq" };
        private readonly int[] _n = new int[] { 1 };
        public IEnumerator<string> GetEnumerator() => ((IEnumerable<string>)_s).GetEnumerator();
        IEnumerator<int> IEnumerable<int>.GetEnumerator() => ((IEnumerable<int>)_n).GetEnumerator();
        IEnumerator IEnumerable.GetEnumerator() => _s.GetEnumerator();
    }

    public static class Api
    {
        public static int Hold<T>(List<T> xs, IComparer<T> comparer) =>
            xs.Count + (comparer.Compare(xs[0], xs[0]) == 0 ? 10 : 0);

        public static int HoldEnum<T>(List<T> xs, IEnumerable<T> seq) =>
            xs.Count + (seq is IEnumerable<string?> ? 20 : 0);

        public static string? Combine<T>(T seed, IEnumerable<T> seq) =>
            seed?.ToString();
    }
}
`
        let contract = fixture.CompileCSharp(inferenceContract, "Inference4321")
        let refArgs = []string{"/r:" + contract}
            .Concat(runtimeReferences.Select((path string) -> "/r:" + path))
            .ToArray()

        const validSource = `import System
import System.Collections.Generic
import System.Linq
import Inference4321

func Main() {
    let r = Rows[int32]()
    r.Add("row")
    r.Add(nil)
    let firstRow string? = r.First()
    let ifaceRows = FixedInterfaceRows[int32]()
    let firstIface string? = ifaceRows.First()
    let ni = NullableItems[string]()
    ni.Add("item")
    ni.Add(nil)
    let firstNi string? = ni.First()
    let xs = List[string]{ "a", "b" }
    let holdContra = Api.Hold(xs, DualNullableComparer())
    let ys = List[string?]{ "a", nil }
    let holdCov = Api.HoldEnum(ys, DualNonNullSeq())
    let combined = Api.Combine("seed", DualNullableSeq())
    Console.Write("${firstRow}|${firstIface}|${firstNi}|${holdContra}|${holdCov}|${combined}")
}
`
        let dll = fixture.Compile(validSource, "InferenceValid4321", executable: true, refArgs)
        IlVerifier.Verify(dll, runtimeReferences.Concat([]string{contract}))
        Assert.Equal(Encoding.UTF8.GetBytes("row|iface|item|12|22|seed"), fixture.RunBytes(dll))

        let rejectedCases = [](Name string, Body string, ExpectedId string){
            (
                "closed-generic-fixed-nullable-base-rejects-nonnull-target",
                "    let r = Rows[int32]()\n    r.Add(nil)\n    let bad string = r.First()",
                "GS0155"
            ),
            (
                "closed-generic-fixed-nullable-interface-rejects-nonnull-target",
                "    let r = FixedInterfaceRows[int32]()\n    let bad string = r.First()",
                "GS0155"
            ),
            (
                "mixed-exact-nullable-and-nonnull-comparer-rejected",
                "    let ys = List[string?]{ \"a\", nil }\n    let bad = Api.Hold(ys, DualNonNullComparer())",
                "GS0154"
            ),
            (
                "mixed-exact-nonnull-and-nullable-seq-rejected",
                "    let xs = List[string]{ \"a\" }\n    let bad = Api.HoldEnum(xs, DualNullableSeq())",
                "GS0154"
            )
        }
        for (name, body, expectedId) in rejectedCases {
            let source = "import System\nimport System.Collections.Generic\nimport System.Linq\nimport Inference4321\n\nfunc Check() {\n" +
                body +
                "\n}\n"
            let (code, output) = fixture.TryCompile(source, "InferenceRejected4321_" + name, executable: false, refArgs)
            Assert.True(code != 0, name + ": expected failure " + expectedId + ", got exit 0:\n" + output)
            Assert.Contains("error " + expectedId + ":", output, StringComparison.Ordinal)
            Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
            Assert.False(File.Exists(Path.Combine(fixture.Directory, "InferenceRejected4321_" + name + ".dll")))
        }
    }

    /// PR #6265 (PRRT_kwDOCzQNb86-N3Ts): a user-defined implicit operator to the
    /// nullability-aware parameter type keeps an imported argument applicable, as
    /// for a source parameter, and the operator executes. Without the operator the
    /// imported call still reports GS0154 for the inner nullability. A CLR operator
    /// matched on erased types does not prove its result and does not lift GS0154.
    @Fact
    func UserImplicitOperatorToNullableContainer_SatisfiesImportedParameter_CompileVerifyAndRejectWithout() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = HostRuntime.Assemblies()
        const sinkContract = `#nullable enable
using System.Collections.Generic;

namespace OpSink4321
{
    public static class Sink
    {
        public static int Take(List<string?> xs) => xs.Count;
        public static int TakeW(W<string?> xs) { xs.Add(null); return xs.Count; }
    }

    public class W<T> : List<T>
    {
        public static implicit operator W<T>(W<string> w) => (W<T>)(object)w;
    }
}
`
        let contract = fixture.CompileCSharp(sinkContract, "OpSink4321")
        let refArgs = []string{"/r:" + contract}
            .Concat(runtimeReferences.Select((path string) -> "/r:" + path))
            .ToArray()
        const validSource = `import System
import System.Collections.Generic
import OpSink4321

class Rows : List[string] {
}

func operator implicit(value Rows) List[string?] {
    Console.Write("op|")
    let copy = List[string?]()
    for var i = 0; i < value.Count; i++ {
        copy.Add(value[i])
    }
    copy.Add(nil)
    return copy
}

func TakeLocal(xs List[string?]) int32 -> xs.Count

func Main() {
    let r = Rows()
    r.Add("a")
    Console.Write("${TakeLocal(r)}|${Sink.Take(r)}|${r.Count}")
}
`
        let dll = fixture.Compile(validSource, "OpValid4321", executable: true, refArgs)
        IlVerifier.Verify(dll, runtimeReferences.Concat([]string{contract}))
        Assert.Equal(Encoding.UTF8.GetBytes("op|op|2|2|1"), fixture.RunBytes(dll))

        let rejectedCases = [](Name string, Operator string, Body string, Expected string){
            ("no-operator", "", "func Check(r Rows) int32 -> Sink.Take(r)", "(7,39,7,40): error GS0154:"),
            (
                "wrong-result-operator",
                "func operator implicit(value Rows) List[string] -> List[string]()\n",
                "func Check(r Rows) int32 -> Sink.Take(r)",
                "(8,39,8,40): error GS0154:"
            ),
            ("no-operator-storage-alias", "", "func Check(r Rows) List[string?] -> r", "(7,37,7,38): error GS0155:"),
            (
                "clr-operator-result-is-unproven",
                "",
                "func Check(w W[string]) int32 -> Sink.TakeW(w)",
                "(7,45,7,46): error GS0154:"
            ),
            (
                "operator-does-not-license-as-alias",
                "func operator implicit(value Rows) List[string?] -> List[string?]()\n",
                "func Check(r Rows) List[string?]? -> r as List[string?]",
                "(8,38,8,56): error GS0637:"
            )
        }
        Assert.NotEmpty(rejectedCases)
        for (name, op, body, expected) in rejectedCases {
            let source = "import System.Collections.Generic\nimport OpSink4321\n\nclass Rows : List[string] {\n}\n\n" +
                op +
                body +
                "\n"
            let (code, output) = fixture.TryCompile(source, "OpRejected4321_" + name, executable: false, refArgs)
            Assert.True(code != 0, name + ": expected failure " + expected + ", got exit 0:\n" + output)
            Assert.Contains("OpRejected4321_" + name + ".gs" + expected, output, StringComparison.Ordinal)
            Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
            Assert.False(File.Exists(Path.Combine(fixture.Directory, "OpRejected4321_" + name + ".dll")))
        }
    }

    /// Issue #6311: a non-container source whose user-defined implicit operator
    /// returns the wrong inner nullability (`Other -> List[string]`) must not
    /// satisfy an imported `List[string?]` parameter (static, constructor,
    /// receiver-projected generic, or widening-interface generic), nor may an
    /// imported operator (`ImportedOther -> List[string]`) bypass the contract.
    /// Safe-result operators, covariant overload selection, platform widening
    /// (`List[string!] -> List[string?]`), and once-only evaluation compile,
    /// verify strictly with ILVerify, and execute with exact output bytes.
    @Fact
    func NonContainerUserImplicitOperatorResult_EnforcesImportedParameterInnerNullability_CompileVerifyRunAndReject() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = HostRuntime.Assemblies()
        let baseRefArgs = runtimeReferences.Select((path string) -> "/r:" + path).ToArray()

        const oplibSource = `package oplib
import System
import System.Collections.Generic

class Sink {
    shared {
        func Take(xs List[string?]) int32 {
            Console.Write("take|")
            xs.Add(nil)
            return xs.Count
        }

        func TakeNonNull(xs List[string]) int32 -> xs.Count

        func TakeOverloaded(xs List[string?]) int32 -> 1

        func TakeOverloaded(xs IEnumerable[string?]) int32 {
            Console.Write("cov|")
            var n = 0
            for _ in xs {
                n += 1
            }
            return n
        }
    }
}

class SinkBox {
    var Count int32

    init(xs List[string?]) {
        Console.Write("ctor|")
        xs.Add(nil)
        Count = xs.Count
    }
}

class GenericSink[T] {
    func Take(xs List[T]) int32 {
        Console.Write("gen|")
        return xs.Count
    }
}

class ImportedOther {
    var Held List[string] = List[string]()
}

func operator implicit(value ImportedOther) List[string] -> value.Held

class ImportedSafe {
    var Held List[string?] = List[string?]()
}

func operator implicit(value ImportedSafe) List[string?] -> value.Held
`
        let oplibDll = fixture.Compile(oplibSource, "oplib", executable: false, baseRefArgs)
        IlVerifier.Verify(oplibDll, runtimeReferences)

        const obliviousContract = `#nullable disable
using System.Collections.Generic;

namespace ObliviousOpLib6311
{
    public sealed class ObliviousOther
    {
        public readonly List<string> Held = new List<string> { "ob" };
        public static implicit operator List<string>(ObliviousOther value) => value.Held;
    }
}
#nullable enable
namespace ObliviousOpLib6311
{
    public sealed class TagName
    {
        public readonly string Value;
        private TagName(string value) => Value = value;

        [return: System.Diagnostics.CodeAnalysis.NotNullIfNotNull(nameof(text))]
        public static implicit operator TagName?(string? text) => text is null ? null : new TagName(text);

        public static string TakeTag(TagName name) => name.Value;
    }
}
`
        let obliviousDll = fixture.CompileCSharp(obliviousContract, "ObliviousOpLib6311")
        let refArgs = []string{"/r:" + oplibDll, "/r:" + obliviousDll}.Concat(baseRefArgs).ToArray()
        let verifyRefs = runtimeReferences.Concat([]string{oplibDll, obliviousDll})

        const validSource = `import System
import System.Collections.Generic
import oplib
import ObliviousOpLib6311

class SafeOther {
    var Held List[string?] = List[string?]()
}

func operator implicit(value SafeOther) List[string?] {
    Console.Write("opSafe|")
    return value.Held
}

class StrictOther {
    var Held List[string] = List[string]()
}

func operator implicit(value StrictOther) List[string] {
    Console.Write("opStrict|")
    return value.Held
}

class NullStrOther {
    var Text string? = "a"
}

func operator implicit(value NullStrOther) string? -> value.Text

func MakeSafe(xs List[string?]) SafeOther {
    Console.Write("srcSafe|")
    let o = SafeOther()
    o.Held = xs
    return o
}

func MakeStrict(xs List[string]) StrictOther {
    Console.Write("srcStrict|")
    let o = StrictOther()
    o.Held = xs
    return o
}

func TakeLocal(xs List[string?]) int32 -> xs.Count

func Main() {
    let safeList = List[string?]()
    safeList.Add("x")
    let a = Sink.Take(MakeSafe(safeList))
    let box = SinkBox(MakeSafe(safeList))
    let gs = GenericSink[string?]()
    let g = gs.Take(MakeSafe(safeList))
    let bucket = List[List[string?]]()
    bucket.Add(MakeSafe(safeList))

    let strictList = List[string]()
    strictList.Add("k")
    let cov = Sink.TakeOverloaded(MakeStrict(strictList))

    let oo = ObliviousOther()
    let obCount = Sink.Take(oo)

    let isafe = ImportedSafe()
    isafe.Held.Add("i")
    let impCount = Sink.Take(isafe)
    let localImpCount = TakeLocal(isafe)

    let ns = NullStrOther()
    let cmp = string.CompareOrdinal(ns, "a")
    let tag = TagName.TakeTag("ok")

    Console.Write("${a}|${box.Count}|${g}|${bucket.Count}|${safeList.Count}|${cov}|${strictList.Count}|${obCount}|${impCount}|${localImpCount}|${cmp}|${tag}")
}
`
        let validDll = fixture.Compile(validSource, "Valid6311", executable: true, refArgs)
        IlVerifier.Verify(validDll, verifyRefs)
        Assert.Equal(
            Encoding.UTF8.GetBytes(
                "srcSafe|opSafe|take|srcSafe|opSafe|ctor|srcSafe|opSafe|gen|srcSafe|opSafe|srcStrict|opStrict|cov|take|take|2|3|3|1|3|1|1|2|2|2|0|ok"
            ),
            fixture.RunBytes(validDll)
        )

        let rejectedCases = [](Name string, Body string, ExpectedSnippets[]string){("exact-repro-imported-and-local", `func TakeLocal(xs List[string?]) int32 -> xs.Count
func Main() {
    let o = Other()
    let a = Sink.Take(o)
    let b = TakeLocal(o)
}`, []string{
                    "(12,23,12,24): error GS0154: Parameter 'xs' requires a value of type 'System.Collections.Generic.List[string?]' but was given a value of type 'Other'.",
                    "(13,23,13,24): error GS0154: Parameter 'xs' requires a value of type 'System.Collections.Generic.List[string?]' but was given a value of type 'Other'."
                }), (
                    "imported-ctor-wrong-result",
                    `func Check(o Other) SinkBox -> SinkBox(o)`,
                    []string{
                        "(9,40,9,41): error GS0154: Parameter 'xs' requires a value of type 'System.Collections.Generic.List[string?]' but was given a value of type 'Other'."
                    }
                ), (
                    "receiver-projected-generic-wrong-result",
                    `func Check(gs GenericSink[string?], o Other) int32 -> gs.Take(o)`,
                    []string{
                        "(9,63,9,64): error GS0154: Parameter 'xs' requires a value of type 'System.Collections.Generic.List[string?]' but was given a value of type 'Other'."
                    }
                ), (
                    "widening-interface-list-add-wrong-result",
                    `func Check(xs List[List[string?]], o Other) { xs.Add(o) }`,
                    []string{
                        "(9,54,9,55): error GS0154: Parameter 'item' requires a value of type 'System.Collections.Generic.List[string?]' but was given a value of type 'Other'."
                    }
                ), ("imported-other-imported-and-local", `func TakeLocal(xs List[string?]) int32 -> xs.Count
func Check(io ImportedOther) int32 -> Sink.Take(io) + TakeLocal(io)`, []string{
                        "(10,49,10,51): error GS0154: Parameter 'xs' requires a value of type 'System.Collections.Generic.List[string?]' but was given a value of type 'oplib.ImportedOther'.",
                        "(10,65,10,67): error GS0154: Parameter 'xs' requires a value of type 'System.Collections.Generic.List[string?]' but was given a value of type 'oplib.ImportedOther'."
                    }), (
                        "oblivious-operator-rejected-at-nonnull",
                        `func Check(oo ObliviousOther) int32 -> Sink.TakeNonNull(oo)`,
                        []string{"(9,57,9,59): error GS0154:"}
                    ), (
                        "notnullifnotnull-operator-nullable-arg-rejected",
                        `func Check(s string?) string -> TagName.TakeTag(s)`,
                        []string{"(9,49,9,50): error GS0154:"}
                    )}
        Assert.NotEmpty(rejectedCases)
        for (name, body, expectedSnippets) in rejectedCases {
            Assert.NotEmpty(expectedSnippets)
            let source = "import System.Collections.Generic\nimport oplib\nimport ObliviousOpLib6311\n\nclass Other {\n    var Held List[string] = List[string]()\n}\nfunc operator implicit(value Other) List[string] -> value.Held\n" +
                body +
                "\n"
            let (code, output) = fixture.TryCompile(source, "Rejected6311_" + name, executable: false, refArgs)
            Assert.True(code != 0, name + ": expected failure, got exit 0:\n" + output)
            for expected in expectedSnippets {
                Assert.Contains("Rejected6311_" + name + ".gs" + expected, output, StringComparison.Ordinal)
            }
            Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
            Assert.False(File.Exists(Path.Combine(fixture.Directory, "Rejected6311_" + name + ".dll")))
        }
    }

    /// PR #6364 review regressions (#6311):
    /// 1) `[return: NotNullIfNotNull]` must not narrow for unconstrained `T` or
    ///    `T class?`, while narrowing for proven non-null constraints (`notnull`,
    ///    `class`, `struct`), concrete non-null operands, and existing platform `T!`
    ///    ordinary calls.
    /// 2) `[AllowNull]` on an imported conversion operator's reference parameter accepts
    ///    a nullable reference operand (`Token?`, `List[string]?`, `nil`) without
    ///    weakening inner nullability (`List[string?]`, `List[string?]?`) or value-type
    ///    nullable storage (`int32?`).
    /// 3) Diagnostic-only wrong-operator candidates (`Other -> List[string]` at
    ///    `Take(List<string?>)`) must not block valid expanded `params object[]`
    ///    overloads (matching G# source overload selection), while sole mismatches
    ///    still report `GS0154` and normal valid overloads keep priority over expanded `params`.
    /// 4) Constrained open generic dispatch (`IConstrainedSink[U].Take(List[U?])`) applies
    ///    valid `Other[U] -> List[U?]` once and rejects wrong `Other[U] -> List[U]` with `GS0154`.
    @Fact
    func ImportedOperatorContracts_EnforceGenericNotNullIfNotNull_AllowNullInput_AndParamsExpansionFallback() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = HostRuntime.Assemblies()
        let baseRefArgs = runtimeReferences.Select((path string) -> "/r:" + path).ToArray()

        const contractSource = `#nullable enable
using System;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;

namespace Review6364Contracts
{
    public sealed class Box<T>
    {
        public readonly T Value;
        private Box(T value) => Value = value;

        [return: NotNullIfNotNull(nameof(value))]
        public static implicit operator Box<T>?(T value) => value is null ? null : new Box<T>(value);
    }

    public sealed class Token
    {
        public readonly int Code;
        public Token(int code) => Code = code;
        public static implicit operator int([AllowNull] Token value) => value?.Code ?? -1;
    }

    public sealed class StrictToken
    {
        public readonly int Code;
        public StrictToken(int code) => Code = code;
        public static implicit operator int(StrictToken value) => value.Code;
    }

    public readonly struct AllowNullListTarget
    {
        public readonly int Count;
        private AllowNullListTarget(int count) => Count = count;
        public static implicit operator AllowNullListTarget([AllowNull] List<string> value) =>
            new AllowNullListTarget(value?.Count ?? -1);
    }

    public readonly struct AllowNullIntTarget
    {
        public readonly int Value;
        private AllowNullIntTarget(int value) => Value = value;
        public static implicit operator AllowNullIntTarget([AllowNull] int value) =>
            new AllowNullIntTarget(value);
    }

    public sealed class NullableIntBox
    {
        public readonly int Value;
        private NullableIntBox(int value) => Value = value;

        [return: NotNullIfNotNull(nameof(value))]
        public static implicit operator NullableIntBox?(int? value) =>
            value.HasValue ? new NullableIntBox(value.Value) : null;
    }

    public sealed class ImportedStrictOther
    {
        public readonly List<string> Held = new List<string>();
        public static implicit operator List<string>(ImportedStrictOther value) => value.Held;
    }

    public static class ExpandedSink
    {
        public static string Take(List<string?> xs)
        {
            Console.Write("list|");
            return "list";
        }

        public static string Take(params object[] xs)
        {
            Console.Write("params|");
            return "params:" + xs.Length;
        }

        public static string TakeSole(List<string?> xs) => "sole";

        public static string TakeNormalObject(List<string?> xs) => "list";

        public static string TakeNormalObject(object x)
        {
            Console.Write("obj|");
            return "obj";
        }

        public static string TakeNormalObject(params object[] xs) => "params";
    }

    public interface IConstrainedSink<U> where U : class
    {
        int Take(List<U?> xs);
    }

    public sealed class ConstrainedNilSink<U> : IConstrainedSink<U> where U : class
    {
        public int Take(List<U?> xs)
        {
            Console.Write("csink|");
            xs.Add(null);
            return xs.Count;
        }
    }
}
#nullable disable
namespace Review6364Contracts
{
    public static class ObliviousStringSource
    {
        public static string GetObliviousPath() => "file.txt";
    }
}
`
        let contractDll = fixture.CompileCSharp(contractSource, "Review6364Contracts")
        let refArgs = []string{"/r:" + contractDll}.Concat(baseRefArgs).ToArray()
        let verifyRefs = runtimeReferences.Concat([]string{contractDll})

        const validSource = `import System
import System.Collections.Generic
import System.Diagnostics.CodeAnalysis
import System.IO
import System.Threading.Tasks
import Review6364Contracts

class Other {
    var Held List[string] = List[string]()
}

func operator implicit(value Other) List[string] {
    Console.Write("op|")
    return value.Held
}

func MakeOther() Other {
    Console.Write("src|")
    return Other()
}

func WrapNullable[T](value T) Box[T]? -> value
func WrapNotNull[T notnull](value T) Box[T] -> value
func WrapClass[T class](value T) Box[T] -> value
func WrapStruct[T struct](value T) Box[T] -> value
func ReadToken(t Token?) int32 -> t
func ReadAllowNullList(xs List[string]?) AllowNullListTarget -> xs

open class SrcToken {
    var Code int32
    init(code int32) { Code = code }
}

class DerivedSrcToken : SrcToken {
    init(code int32) : base(code) { }
}

func operator implicit(@AllowNull value SrcToken) int32 {
    Console.Write("srcOp|")
    if value == nil {
        return -1
    }
    return value.Code
}

class SrcAllowNullListTarget {
    var Count int32
    init(count int32) { Count = count }
}

func operator implicit(@AllowNull value List[string]) SrcAllowNullListTarget {
    if value == nil {
        return SrcAllowNullListTarget(-1)
    }
    return SrcAllowNullListTarget(value.Count)
}

func MakeSrcToken(code int32) SrcToken? {
    Console.Write("srcTok|")
    return DerivedSrcToken(code)
}

func ReadSrcToken(t SrcToken?) int32 -> t
func ReadSrcAllowNullList(xs List[string]?) SrcAllowNullListTarget -> xs

func MakeInt(n int32) int32 {
    Console.Write("intSrc|")
    return n
}

func WrapIntDirect(value int32) NullableIntBox -> value
func WrapIntNullable(value int32?) NullableIntBox? -> value
async func WrapIntAsync(value int32) Task[NullableIntBox] {
    let b NullableIntBox = await Task.FromResult(value)
    return b
}

func TakeLocalExpanded(xs List[string?]) string -> "list"
func TakeLocalExpanded(xs ...object) string -> "params:" + xs.Length.ToString()

class OpenOther[U class] {
    var Held List[U?] = List[U?]()
    func operator implicit(value OpenOther[U]) List[U?] {
        Console.Write("opU|")
        return value.Held
    }
}

func MakeOpenOther[U class](xs List[U?]) OpenOther[U] {
    Console.Write("srcU|")
    let o = OpenOther[U]()
    o.Held = xs
    return o
}

func RunConstrained[U class, S IConstrainedSink[U]](s S, o OpenOther[U]) int32 -> s.Take(o)

func Main() {
    let wnNull = WrapNullable[string?](nil)
    let wnVal = WrapNullable[string?]("ok")
    let wNotNull = WrapNotNull[string]("nn")
    let wClass = WrapClass[string]("cls")
    let wStruct = WrapStruct[int32](7)

    let tokNil = ReadToken(nil)
    let tokVal = ReadToken(Token(42))
    let listNil = ReadAllowNullList(nil)
    let nonNullList = List[string]()
    nonNullList.Add("a")
    let listVal = ReadAllowNullList(nonNullList)

    let expRes = ExpandedSink.Take(MakeOther())
    let normRes = ExpandedSink.TakeNormalObject(MakeOther())
    let impExpRes = ExpandedSink.Take(ImportedStrictOther())
    let localExpRes = TakeLocalExpanded(MakeOther())
    let localImpExpRes = TakeLocalExpanded(ImportedStrictOther())

    let openList = List[string?]()
    openList.Add("a")
    let openCount = RunConstrained[string, ConstrainedNilSink[string]](
        ConstrainedNilSink[string](),
        MakeOpenOther[string](openList)
    )
    let obChanged string = Path.ChangeExtension(ObliviousStringSource.GetObliviousPath(), ".gs")

    let srcTokNil = ReadSrcToken(nil)
    let srcTokDerived = ReadSrcToken(MakeSrcToken(88))
    let srcListNil = ReadSrcAllowNullList(nil)
    let srcListVal = ReadSrcAllowNullList(nonNullList)

    let boxDirect = WrapIntDirect(MakeInt(5))
    let boxAsync = WrapIntAsync(9).GetAwaiter().GetResult()
    let boxNull = WrapIntNullable(nil)
    let boxNullVal = WrapIntNullable(11)

    Console.Write("${wnNull == nil}|${wnVal?.Value}|${wNotNull.Value}|${wClass.Value}|${wStruct.Value}|${tokNil}|${tokVal}|${listNil.Count}|${listVal.Count}|${expRes}|${normRes}|${impExpRes}|${localExpRes}|${localImpExpRes}|${openCount}|${openList.Count}|${obChanged}|${srcTokNil}|${srcTokDerived}|${srcListNil.Count}|${srcListVal.Count}|${boxDirect.Value}|${boxAsync.Value}|${boxNull == nil}|${boxNullVal?.Value}")
}
`
        let validDll = fixture.Compile(validSource, "ValidReview6364", executable: true, refArgs)
        IlVerifier.Verify(validDll, verifyRefs)
        Assert.Equal(
            Encoding.UTF8.GetBytes(
                "src|params|src|obj|params|src|srcU|opU|csink|srcOp|srcTok|srcOp|intSrc|True|ok|nn|cls|7|-1|42|-1|1|params:1|obj|params:1|params:1|params:1|2|2|file.gs|-1|88|-1|1|5|9|True|11"
            ),
            fixture.RunBytes(validDll)
        )

        let rejectedCases = [](Name string, Body string, Expected string){
            (
                "unconstrained-tp-notnullifnotnull",
                `func Wrap[T](value T) Box[T] -> value`,
                "(9,33,9,38): error GS0155:"
            ),
            (
                "nullable-class-tp-notnullifnotnull",
                `func Wrap[T class?](value T) Box[T] -> value`,
                "(9,40,9,45): error GS0155:"
            ),
            (
                "allownull-list-wrong-inner-nonnull-outer",
                `func Check(xs List[string?]) AllowNullListTarget -> xs`,
                "(9,53,9,55): error GS0155:"
            ),
            (
                "allownull-list-wrong-inner-nullable-outer",
                `func Check(xs List[string?]?) AllowNullListTarget -> xs`,
                "(9,54,9,56): error GS0155:"
            ),
            ("strict-token-nullable-rejected", `func Check(t StrictToken?) int32 -> t`, "(9,37,9,38): error GS0155:"),
            (
                "allownull-value-type-nullable-rejected",
                `func Check(x int32?) AllowNullIntTarget -> x`,
                "(9,44,9,45): error GS0155:"
            ),
            (
                "sole-wrong-operator-still-gs0154",
                `func Check(o Other) string -> ExpandedSink.TakeSole(o)`,
                "(9,53,9,54): error GS0154: Parameter 'xs' requires a value of type 'System.Collections.Generic.List[string?]' but was given a value of type 'Other'."
            ),
            ("constrained-open-wrong-operator-gs0154", `class BadOpenOther[U class] {
    var Held List[U] = List[U]()
    func operator implicit(value BadOpenOther[U]) List[U] -> value.Held
}
func Run[U class, S IConstrainedSink[U]](s S, o BadOpenOther[U]) int32 -> s.Take(o)`, "(13,82,13,83): error GS0154: Parameter 'xs' requires a value of type 'System.Collections.Generic.List[U?]' but was given a value of type 'BadOpenOther[U]'."),
            ("source-allownull-wrong-inner-nonnull-outer", `class SrcListTarget { }
func operator implicit(@AllowNull value List[string]) SrcListTarget -> SrcListTarget()
func Check(xs List[string?]) SrcListTarget -> xs`, "(11,47,11,49): error GS0155:"),
            ("source-allownull-wrong-inner-nullable-outer", `class SrcListTarget { }
func operator implicit(@AllowNull value List[string]) SrcListTarget -> SrcListTarget()
func Check(xs List[string?]?) SrcListTarget -> xs`, "(11,48,11,50): error GS0155:"),
            ("source-non-allownull-nullable-rejected", `class SrcStrict { }
func operator implicit(value SrcStrict) int32 -> 1
func Check(s SrcStrict?) int32 -> s`, "(11,35,11,36): error GS0155:"),
            ("source-allownull-value-type-nullable-rejected", `class SrcIntTarget { }
func operator implicit(@AllowNull value int32) SrcIntTarget -> SrcIntTarget()
func Check(x int32?) SrcIntTarget -> x`, "(11,38,11,39): error GS0155:"),
            (
                "nullable-value-operand-notnullifnotnull-rejected",
                `func Wrap(value int32?) NullableIntBox -> value`,
                "(9,43,9,48): error GS0155:"
            ),
            ("nil-operand-notnullifnotnull-rejected", `func Wrap() NullableIntBox -> nil`, "(9,31,9,34): error GS0155:")
        }
        Assert.NotEmpty(rejectedCases)
        for (name, body, expected) in rejectedCases {
            let source = "import System.Collections.Generic\nimport System.Diagnostics.CodeAnalysis\nimport Review6364Contracts\n\nclass Other {\n    var Held List[string] = List[string]()\n}\nfunc operator implicit(value Other) List[string] -> value.Held\n" +
                body +
                "\n"
            let (code, output) = fixture.TryCompile(source, "RejectedReview6364_" + name, executable: false, refArgs)
            Assert.True(code != 0, name + ": expected failure " + expected + ", got exit 0:\n" + output)
            Assert.Contains("RejectedReview6364_" + name + ".gs" + expected, output, StringComparison.Ordinal)
            Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
            Assert.False(File.Exists(Path.Combine(fixture.Directory, "RejectedReview6364_" + name + ".dll")))
        }
    }

    /// PR #6265 (PRRT_kwDOCzQNb86-UbcC): a constrained call through a type
    /// parameter applies the source operator that waived the container rejection
    /// against the open parameter contract `List<U?>`, for instance and static
    /// abstract members. The operator runs once per call, the sink writes `nil`
    /// into the fresh list, and the strict `Rows[U]` storage keeps its count.
    @Fact
    func ConstrainedOpenCall_AppliesWaivingSourceOperator_CompileVerifyAndRejectWithout() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = HostRuntime.Assemblies()
        const sinkContract = `#nullable enable
using System.Collections.Generic;

namespace OpenSink4321
{
    public interface ISink<U> where U : class
    {
        int Take(List<U?> xs);
        static abstract int TakeStatic(List<U?> xs);
    }

    public sealed class NilSink<U> : ISink<U> where U : class
    {
        public int Take(List<U?> xs) { xs.Add(null); return xs.Count; }
        public static int TakeStatic(List<U?> xs) { xs.Add(null); return xs.Count + 100; }
    }
}
`
        let contract = fixture.CompileCSharp(sinkContract, "OpenSink4321")
        let refArgs = []string{"/r:" + contract}
            .Concat(runtimeReferences.Select((path string) -> "/r:" + path))
            .ToArray()
        const prefix = `import System
import System.Collections.Generic
import OpenSink4321

`
        let validSource = prefix + `class Counter {
    shared {
        var Calls int32 = 0
    }
}

class Rows[U class] : List[U] {
    func operator implicit(value Rows[U]) List[U?] {
        Counter.Calls = Counter.Calls + 1
        let copy = List[U?]()
        for var i = 0; i < value.Count; i++ {
            copy.Add(value[i])
        }
        return copy
    }
}

func RunInstance[U class, S ISink[U]](s S, r Rows[U]) int32 -> s.Take(r)

func RunStatic[U class, S ISink[U]](r Rows[U]) int32 -> S.TakeStatic(r)

func Main() {
    let r = Rows[string]()
    r.Add("a")
    let a = RunInstance[string, NilSink[string]](NilSink[string](), r)
    let b = RunStatic[string, NilSink[string]](r)
    Console.Write("${a}|${b}|${Counter.Calls}|${r.Count}")
}
`
        let dll = fixture.Compile(validSource, "OpenSinkValid4321", executable: true, refArgs)
        // ADR-0089: only the static-virtual `constrained. call` in RunStatic takes the known verifier exemption.
        IlVerifier.Verify(
            dll,
            runtimeReferences.Concat([]string{contract}),
            IlVerifier.KnownIssues.StaticVirtualInterface,
            "<Program>\\.RunStatic$$"
        )
        Assert.Equal(Encoding.UTF8.GetBytes("2|102|2|1"), fixture.RunBytes(dll))

        let rejectedCases = [](Name string, Operator string, Expected string){
            ("no-operator", "", "(8,71,8,72): error GS0154:"),
            (
                "wrong-result-operator",
                "    func operator implicit(value Rows[U]) List[U] -> List[U]()\n",
                "(9,71,9,72): error GS0154:"
            )
        }
        Assert.NotEmpty(rejectedCases)
        for (name, op, expected) in rejectedCases {
            let source = prefix +
                "class Rows[U class] : List[U] {\n" +
                op +
                "}\n\n" +
                "func RunInstance[U class, S ISink[U]](s S, r Rows[U]) int32 -> s.Take(r)\n"
            let (code, output) = fixture.TryCompile(source, "OpenSinkRejected4321_" + name, executable: false, refArgs)
            Assert.True(code != 0, name + ": expected failure " + expected + ", got exit 0:\n" + output)
            Assert.Contains("OpenSinkRejected4321_" + name + ".gs" + expected, output, StringComparison.Ordinal)
            Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
            Assert.False(File.Exists(Path.Combine(fixture.Directory, "OpenSinkRejected4321_" + name + ".dll")))
        }
    }

    /// PR #6265 (PRRT_kwDOCzQNb86-MdzB): the hierarchy projection walks a complete
    /// finite metadata hierarchy. `D0<T> : … : D256<T> : List<T>` reaches
    /// `IEnumerable<T>` past 256 levels, and `Grow0<T> : Grow1<T[]> : Grow2<T[][]>`
    /// grows its arguments on a finite path. Both keep their inner `?` for
    /// conversion and inference, and both reject a non-null view.
    @Fact
    func DeepAndGrowingFiniteMetadataHierarchies_ProjectCompletely_CompileVerifyAndRejectInvalid() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = HostRuntime.Assemblies()
        let contractSource = StringBuilder(
            "#nullable enable\nusing System.Collections.Generic;\nnamespace Deep4321\n{\n"
        )
        contractSource.Append("    public class D256<T> : List<T> { }\n")
        for var i = 255; i >= 0; i-- {
            contractSource.Append("    public class D${i}<T> : D${i + 1}<T> { }\n")
        }
        contractSource.Append(`    public class Grow2<T> : List<T> { }
    public class Grow1<T> : Grow2<T[]> { }
    public class Grow0<T> : Grow1<T[]> { }
    public static class Make
    {
        public static D0<string?> Deep() => new D0<string?> { null, "x" };
        public static Grow0<string?> Growing() => new Grow0<string?> { new[] { new string?[] { null } } };
    }
}
`)
        let contract = fixture.CompileCSharp(contractSource.ToString(), "Deep4321")
        let refArgs = []string{"/r:" + contract}
            .Concat(runtimeReferences.Select((path string) -> "/r:" + path))
            .ToArray()
        const prefix = `import System
import System.Collections.Generic
import System.Linq
import Deep4321

`
        let validSource = prefix + `func Main() {
    let deep = Make.Deep()
    let view IEnumerable[string?] = deep
    let first string? = Enumerable.First(deep)
    let growing = Make.Growing()
    let growView IEnumerable[[][]string?] = growing
    let growFirst [][]string? = Enumerable.First(growing)
    Console.Write("${first == nil}|${Enumerable.Count(view)}|${growFirst[0][0] == nil}|${Enumerable.Count(growView)}")
}
`
        let dll = fixture.Compile(validSource, "DeepValid4321", executable: true, refArgs)
        IlVerifier.Verify(dll, runtimeReferences.Concat([]string{contract}))
        Assert.Equal(Encoding.UTF8.GetBytes("True|2|True|1"), fixture.RunBytes(dll))

        let rejectedCases = [](Name string, Body string, Expected string){
            ("deep-nonnull-view", "    let bad IEnumerable[string] = Make.Deep()", "(7,35,7,46): error GS0155:"),
            ("deep-nonnull-first", "    let bad string = Enumerable.First(Make.Deep())", "(7,22,7,51): error GS0155:"),
            (
                "growing-nonnull-view",
                "    let bad IEnumerable[[][]string] = Make.Growing()",
                "(7,39,7,53): error GS0155:"
            )
        }
        Assert.NotEmpty(rejectedCases)
        for (name, body, expected) in rejectedCases {
            let source = prefix + "func Check() {\n" + body + "\n}\n"
            let (code, output) = fixture.TryCompile(source, "DeepRejected4321_" + name, executable: false, refArgs)
            Assert.True(code != 0, name + ": expected failure " + expected + ", got exit 0:\n" + output)
            Assert.Contains("DeepRejected4321_" + name + ".gs" + expected, output, StringComparison.Ordinal)
            Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
            Assert.False(File.Exists(Path.Combine(fixture.Directory, "DeepRejected4321_" + name + ".dll")))
        }
    }

    /// PR #6265 (PRRT_kwDOCzQNb8691fTH): a metadata `List<string?>` bound and a
    /// nullable `NullRows : List<string?>` bound fix `T` at `List[string?]?` in
    /// both argument orders, through source inference (`Pick`) and imported
    /// inference (`ImmutableArray.Create`). The fixed base keeps its inner `?`.
    /// A `StrictRows : List<string>` bound has no valid `T`, the fixed `T` stays
    /// nullable at the top level, and a `notnull` type parameter is not lifted.
    @Fact
    func NullableDerivedAndAnnotatedBaseBounds_FixNullableBaseInBothOrders_CompileVerifyAndRejectInvalid() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = HostRuntime.Assemblies()
        const mergeContract = `#nullable enable
using System.Collections.Generic;

namespace Merge4321
{
    public sealed class NullRows : List<string?> { }

    public sealed class StrictRows : List<string> { }

    public static class Src
    {
        public static List<string?> Items() => new List<string?> { null };
        public static NullRows? MaybeRows() => new NullRows { "r" };
        public static StrictRows? MaybeStrict() => new StrictRows { "s" };
        public static NullRows Rows() => new NullRows { "n" };
    }

    public static class Api
    {
        public static T[] Pair<T>(T a, T b) where T : notnull => new[] { a, b };
    }
}
`
        let contract = fixture.CompileCSharp(mergeContract, "Merge4321")
        let refArgs = []string{"/r:" + contract}
            .Concat(runtimeReferences.Select((path string) -> "/r:" + path))
            .ToArray()
        const prefix = `import System
import System.Collections.Generic
import System.Collections.Immutable
import Merge4321

func Pick[T](a T, b T) T -> b

`
        let validSource = prefix + `func Main() {
    let xs = Src.Items()
    let rows = Src.MaybeRows()
    let local = List[string?]()
    let p1 List[string?]? = Pick(xs, rows)
    let p2 List[string?]? = Pick(rows, xs)
    let c1 ImmutableArray[List[string?]?] = ImmutableArray.Create(xs, rows)
    let c2 ImmutableArray[List[string?]?] = ImmutableArray.Create(rows, xs)
    let c3 ImmutableArray[List[string?]?] = ImmutableArray.Create(local, rows)
    let pairs []List[string?] = Api.Pair(xs, Src.Rows())
    p1!!.Add(nil)
    Console.Write("${p1!!.Count}|${p2!!.Count}|${c1[1]!!.Count}|${c2[1]!!.Count}|${c3[0]!!.Count}|${pairs.Length}")
}
`
        let dll = fixture.Compile(validSource, "MergeValid4321", executable: true, refArgs)
        IlVerifier.Verify(dll, runtimeReferences.Concat([]string{contract}))
        Assert.Equal(Encoding.UTF8.GetBytes("2|1|2|1|0|2"), fixture.RunBytes(dll))

        let rejectedCases = [](Name string, Body string, Expected string){
            (
                "pick-strict-rows",
                "    let bad = Pick(Src.Items(), Src.MaybeStrict())",
                "(9,33,9,50): error GS0154: Parameter 'b' requires a value of type 'System.Collections.Generic.List[string?]?' but was given a value of type 'Merge4321.StrictRows?'."
            ),
            (
                "pick-strict-rows-reversed",
                "    let bad = Pick(Src.MaybeStrict(), Src.Items())",
                "(9,20,9,37): error GS0154: Parameter 'a' requires a value of type 'System.Collections.Generic.List[string?]?' but was given a value of type 'Merge4321.StrictRows?'."
            ),
            (
                "create-strict-rows",
                "    let bad = ImmutableArray.Create(Src.Items(), Src.MaybeStrict())",
                "(9,37,9,48): error GS0154:"
            ),
            (
                "create-strict-rows-reversed",
                "    let bad = ImmutableArray.Create(Src.MaybeStrict(), Src.Items())",
                "(9,56,9,67): error GS0154:"
            ),
            // Issue #6395: the fixed `T` is `List[string?]?`, so this conversion is the
            // one in `declared-nullable-base-stays-nullable` and reports the same GS0155.
            // The former GS0156 came from comparing the closed `List<string>` with the
            // symbolic `List[string?]` as different runtime types, which sent the
            // conversion to the by-name checked reference rule.
            (
                "pick-fixed-type-stays-nullable",
                "    let bad List[string?] = Pick(Src.Items(), Src.MaybeRows())",
                "(9,29,9,63): error GS0155: Cannot convert type 'System.Collections.Generic.List[string?]?' to 'System.Collections.Generic.List[string?]'."
            ),
            (
                "declared-nullable-base-stays-nullable",
                "    let rows List[string?]? = Src.Items()\n    let bad List[string?] = rows",
                "(10,29,10,33): error GS0155: Cannot convert type 'System.Collections.Generic.List[string?]?' to 'System.Collections.Generic.List[string?]'."
            ),
            (
                "notnull-type-parameter-keeps-conflict",
                "    let bad = Api.Pair(Src.Items(), Src.MaybeRows())",
                "(9,37,9,52): error GS0154:"
            ),
            (
                "create-fixed-type-stays-nullable",
                "    let bad ImmutableArray[List[string?]] = ImmutableArray.Create(Src.Items(), Src.MaybeRows())",
                "(9,45,9,96): error GS0155: Cannot convert type 'System.Collections.Immutable.ImmutableArray[System.Collections.Generic.List[string?]?]' to 'System.Collections.Immutable.ImmutableArray[System.Collections.Generic.List[string?]]'."
            )
        }
        Assert.NotEmpty(rejectedCases)
        for (name, body, expected) in rejectedCases {
            let source = prefix + "func Check() {\n" + body + "\n}\n"
            let (code, output) = fixture.TryCompile(source, "MergeRejected4321_" + name, executable: false, refArgs)
            Assert.True(code != 0, name + ": expected failure " + expected + ", got exit 0:\n" + output)
            Assert.True(
                output.Contains("MergeRejected4321_" + name + ".gs" + expected, StringComparison.Ordinal),
                name + ": expected '" + expected + "' in:\n" + output
            )
            Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
            Assert.False(File.Exists(Path.Combine(fixture.Directory, "MergeRejected4321_" + name + ".dll")))
        }
    }

    /// PR #6265 ROOT2 (PRRT_kwDOCzQNb869wk9U): symbolic and open generic receivers
    /// (`Rows[T]`, `Rows[Marker]`, `FixedInterfaceRows[T]`, `FixedInterfaceRows[Marker]`,
    /// `NullableItems[Marker]`, `NullableItems[TRef]`) preserve declared hierarchy nullability
    /// while unconstrained `NullableItems[T]` retains `T` per ADR-0193.
    @Fact
    func SymbolicAndOpenGenericHierarchyNullableProjection_CompileVerifyAndRejectInvalid() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = HostRuntime.Assemblies()
        const contractSource = `#nullable enable
using System.Collections;
using System.Collections.Generic;

namespace SymbolicHierarchy4321
{
    public sealed class Rows<T> : List<string?> { }

    public sealed class NullableItems<T> : List<T?> { }

    public sealed class FixedInterfaceRows<T> : IEnumerable<string?>
    {
        private readonly string?[] _items = new string?[] { "iface", null };
        public IEnumerator<string?> GetEnumerator() => ((IEnumerable<string?>)_items).GetEnumerator();
        IEnumerator IEnumerable.GetEnumerator() => _items.GetEnumerator();
    }
}
`
        let contract = fixture.CompileCSharp(contractSource, "SymbolicHierarchy4321")
        let refArgs = []string{"/r:" + contract}
            .Concat(runtimeReferences.Select((path string) -> "/r:" + path))
            .ToArray()

        const validSource = `import System
import System.Collections.Generic
import System.Linq
import SymbolicHierarchy4321

class Marker {
    public let Tag string

    init(tag string) {
        Tag = tag
    }
}

func ReadRowsOpen[T](r Rows[T]) string? -> r.First()

func ReadIfaceOpen[T](r FixedInterfaceRows[T]) string? -> r.First()

func ReadItemsOpen[T](items NullableItems[T]) T -> items.First()

func ReadItemsRef[T class](items NullableItems[T]) T? -> items.First()

func Main() {
    let rOpen = Rows[int32]()
    rOpen.Add("open-row")
    rOpen.Add(nil)
    let rMarker = Rows[Marker]()
    rMarker.Add("marker-row")
    rMarker.Add(nil)
    let firstMarkerRow string? = rMarker.First()
    let ifaceOpen = FixedInterfaceRows[int32]()
    let ifaceMarker = FixedInterfaceRows[Marker]()
    let firstMarkerIface string? = ifaceMarker.First()
    let itemsInt = NullableItems[int32]()
    itemsInt.Add(7)
    let itemsMarker = NullableItems[Marker]()
    itemsMarker.Add(Marker("m"))
    itemsMarker.Add(nil)
    let firstMarkerItem Marker? = itemsMarker.First()
    let firstRefItem Marker? = ReadItemsRef[Marker](itemsMarker)
    Console.Write("${ReadRowsOpen[int32](rOpen)}|${firstMarkerRow}|${ReadIfaceOpen[int32](ifaceOpen)}|${firstMarkerIface}|${ReadItemsOpen[int32](itemsInt)}|${firstMarkerItem?.Tag}|${firstRefItem?.Tag}")
}
`
        let dll = fixture.Compile(validSource, "SymbolicHierarchyValid4321", executable: true, refArgs)
        IlVerifier.Verify(dll, runtimeReferences.Concat([]string{contract}))
        Assert.Equal(Encoding.UTF8.GetBytes("open-row|marker-row|iface|iface|7|m|m"), fixture.RunBytes(dll))

        let rejectedCases = [](Name string, Declaration string){
            ("rows-open-tp-nonnull", "func Bad[T](r Rows[T]) string -> r.First()"),
            ("rows-marker-nonnull", "func Bad(r Rows[Marker]) string -> r.First()"),
            ("iface-open-tp-nonnull", "func Bad[T](r FixedInterfaceRows[T]) string -> r.First()"),
            ("iface-marker-nonnull", "func Bad(r FixedInterfaceRows[Marker]) string -> r.First()"),
            ("items-marker-nonnull", "func Bad(items NullableItems[Marker]) Marker -> items.First()"),
            ("items-ref-tp-nonnull", "func Bad[T class](items NullableItems[T]) T -> items.First()")
        }
        for (name, declaration) in rejectedCases {
            let source = "import System\nimport System.Collections.Generic\nimport System.Linq\nimport SymbolicHierarchy4321\n\nclass Marker {}\n\n" +
                declaration +
                "\n"
            let (code, output) = fixture.TryCompile(
                source,
                "SymbolicHierarchyRejected4321_" + name,
                executable: false,
                refArgs
            )
            Assert.True(code != 0, name + ": expected GS0155, got exit 0:\n" + output)
            Assert.Contains("error GS0155:", output, StringComparison.Ordinal)
            Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
            Assert.False(File.Exists(Path.Combine(fixture.Directory, "SymbolicHierarchyRejected4321_" + name + ".dll")))
        }
    }

    /// PR #6265 PRRT_kwDOCzQNb869zdHw: annotated ValueTuple<T1..T7, TRest> with non-tuple TRest
    /// (`int`) must be rejected by tuple-shape flattening just like unannotated shapes, while
    /// genuine 8- and 9-element annotated tuples flatten and preserve nested TRest nullability.
    @Fact
    func AnnotatedValueTupleWithNonTupleTRest_RejectsInvalidLayoutAndPreservesValidEightPlusTuples() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = HostRuntime.Assemblies()
        const contractSource = `#nullable enable
using System;

namespace TupleTRest4321
{
    public static class TupleApi
    {
        public static ValueTuple<string?, int, int, int, int, int, int, int> BadRest() =>
            new ValueTuple<string?, int, int, int, int, int, int, int>("a", 1, 2, 3, 4, 5, 6, 7);

        public static (string?, int, int, int, int, int, int, int) GoodEight() =>
            ("ok", 1, 2, 3, 4, 5, 6, 8);

        public static (string?, int, int, int, int, int, int, string?, string?) GoodNine() =>
            ("nine", 1, 2, 3, 4, 5, 6, null, "tail");

        public static int AcceptEight((string?, int, int, int, int, int, int, int) t) =>
            (t.Item1?.Length ?? 0) + t.Item8;

        public static int AcceptNine((string?, int, int, int, int, int, int, string?, string?) t) =>
            (t.Item1?.Length ?? 0) + (t.Item8 == null ? 10 : 0) + (t.Item9?.Length ?? 0);
    }
}
`
        let contract = fixture.CompileCSharp(contractSource, "TupleTRest4321")
        let refArgs = []string{"/r:" + contract}
            .Concat(runtimeReferences.Select((path string) -> "/r:" + path))
            .ToArray()

        const validSource = `import System
import TupleTRest4321

func Main() {
    let e (string?, int32, int32, int32, int32, int32, int32, int32) = TupleApi.GoodEight()
    let n (string?, int32, int32, int32, int32, int32, int32, string?, string?) = TupleApi.GoodNine()
    Console.Write("${TupleApi.AcceptEight(e)}|${TupleApi.AcceptNine(n)}")
}
`
        let dll = fixture.Compile(validSource, "TupleTRestValid4321", executable: true, refArgs)
        IlVerifier.Verify(dll, runtimeReferences.Concat([]string{contract}))
        Assert.Equal(Encoding.UTF8.GetBytes("10|18"), fixture.RunBytes(dll))

        let rejectedCases = [](Name string, Body string, ExpectedId string){
            (
                "annotated-non-tuple-trest-assignment-rejected",
                "    let bad (string?, int32, int32, int32, int32, int32, int32, int32) = TupleApi.BadRest()",
                "GS0155"
            ),
            (
                "annotated-non-tuple-trest-argument-rejected",
                "    let bad = TupleApi.AcceptEight(TupleApi.BadRest())",
                "GS0159"
            ),
            (
                "annotated-nine-tuple-trest-nullability-preserved",
                "    let bad (string, int32, int32, int32, int32, int32, int32, string, string) = TupleApi.GoodNine()",
                "GS0155"
            )
        }
        for (name, body, expectedId) in rejectedCases {
            let source = "import System\nimport TupleTRest4321\n\nfunc Check() {\n" + body + "\n}\n"
            let (code, output) = fixture.TryCompile(
                source,
                "TupleTRestRejected4321_" + name,
                executable: false,
                refArgs
            )
            Assert.True(code != 0, name + ": expected " + expectedId + ", got exit 0:\n" + output)
            Assert.True(
                output.Contains("error " + expectedId + ":", StringComparison.Ordinal),
                name + ": expected error " + expectedId + ":\n" + output
            )
            Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
            Assert.False(File.Exists(Path.Combine(fixture.Directory, "TupleTRestRejected4321_" + name + ".dll")))
        }
    }

    /// PR #6265 DUCK blocker: TypeSymbolShapeTree must never truncate finite nested
    /// generic types at an arbitrary depth (e.g. 128), so sound 132-deep covariant
    /// conversions (`Out^132[Leaf] -> Out^132[object]`) compile, verify, and execute
    /// without false homeomorphic-embedding rejection while invalid narrowing still fails.
    @Fact
    func DeepCovariantSourceInterfaceBeyondDepth128_CompilesVerifiesAndRejectsInvalidNarrowing() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtimeReferences = HostRuntime.Assemblies()
        let refArgs = runtimeReferences.Select((path string) -> "/r:" + path).ToArray()
        let Wrap = func(inner string, depth int32) string {
            let sb = StringBuilder()
            for var i = 0; i < depth; i++ {
                sb.Append("Out[")
            }
            sb.Append(inner)
            for var i = 0; i < depth; i++ {
                sb.Append(']')
            }
            return sb.ToString()
        }
        let shallowLeaf = Wrap("Leaf", 4)
        let shallowObj = Wrap("object", 4)
        let deepLeaf = Wrap("Leaf", 132)
        let deepObj = Wrap("object", 132)
        let deepNullLeaf = Wrap("Leaf?", 132)
        let validSource = "import System\n\n" +
            "interface Out[out T] {}\n" +
            "class Leaf {}\n" +
            "class Box[T] : Out[T] {}\n\n" +
            "func WidenShallow(x " +
            shallowLeaf +
            ") " +
            shallowObj +
            " -> x\n" +
            "func WidenDeep(x " +
            deepLeaf +
            ") " +
            deepObj +
            " -> x\n" +
            "func WidenDeepNullable(x " +
            deepLeaf +
            ") " +
            deepNullLeaf +
            " -> x\n\n" +
            "func Main() {\n" +
            "    let s " +
            shallowLeaf +
            " = Box[" +
            Wrap("Leaf", 3) +
            "]()\n" +
            "    let sw = WidenShallow(s)\n" +
            "    let d " +
            deepLeaf +
            " = Box[" +
            Wrap("Leaf", 131) +
            "]()\n" +
            "    let dw = WidenDeep(d)\n" +
            "    let dn = WidenDeepNullable(d)\n" +
            "    Console.Write(object.ReferenceEquals(s, sw).ToString() + \"|\" + object.ReferenceEquals(d, dw).ToString() + \"|\" + object.ReferenceEquals(d, dn).ToString())\n" +
            "}\n"
        let dll = fixture.Compile(validSource, "DeepCovariant132Valid4321", executable: true, refArgs)
        IlVerifier.Verify(dll, runtimeReferences)
        Assert.Equal(Encoding.UTF8.GetBytes("True|True|True"), fixture.RunBytes(dll))

        let badNarrowingSource = "import System\n\n" +
            "interface Out[out T] {}\n" +
            "class Leaf {}\n\n" +
            "func BadNarrow(x " +
            deepNullLeaf +
            ") " +
            deepLeaf +
            " -> x\n"
        let (code, output) = fixture.TryCompile(
            badNarrowingSource,
            "DeepCovariant132Rejected4321",
            executable: false,
            refArgs
        )
        Assert.True(code != 0, "expected GS0155 on deep nullable->nonnull narrowing, got exit 0:\n" + output)
        Assert.Contains("error GS0155:", output, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "DeepCovariant132Rejected4321.dll")))
    }

    shared {
        private const ContractSource string = `#nullable enable
using System;
using System.Collections.Generic;

namespace Contract4321
{
    public class Box<T>
    {
        public T Value;
        public Box(T value) { Value = value; }
    }

    public class Mixed<T> : List<string?>
    {
    }

    public interface IMixed<out T, in U> : IEnumerable<T>
    {
        void Consume(U value);
    }

    public class MixedConsumer<T, U> : List<T>, IMixed<T, U>
    {
        public void Consume(U value) { }
    }

    public interface IReaders<out T> : IEnumerable<Func<T>>
    {
    }

    public class Readers<T> : List<Func<T>>, IReaders<T>
    {
    }

    public static class Sinks
    {
        public static void TakeList(List<string> xs) { }
        public static void TakeNullableList(List<string?> xs) { }
        public static void TakeEnum(IEnumerable<string> xs) { }
        public static IEnumerable<string?> NullableSeq() => new List<string?> { null };
        public static List<string?> NullableList() => new List<string?> { null };
        public static List<string?>[] NullableListArray() => new[] { new List<string?> { null } };
        public static (string?, int)[] Rows() => new (string?, int)[] { (null, 1) };
        public static (int, int, int, int, int, int, int, string?)[] LongRows() =>
            new (int, int, int, int, int, int, int, string?)[] { (1, 2, 3, 4, 5, 6, 7, null) };
    }

#nullable disable
    public static class Ob
    {
        public static List<string> Strings() => new List<string> { "x", null };
        public static Mixed<object> Mixed() => new Mixed<object> { null };
        public static (string, T) ObPair<T>(T value) => (null, value);
    }
}`

        private func BuildSource(body string) string -> `import System
import System.Collections.Generic
import Contract4321

open class NativeBase[T] {
    private var _value T
    init(value T) { _value = value }
    func Set(value T) { _value = value }
    func Get() T -> _value
}

class NativeDerived[T] : NativeBase[T] {
    init(value T) : base(value) {}
}

class NativePrivBox[T] {
    private var _value T
    init(value T) { _value = value }
}

class MutableConsumer[T] : IComparer[T] {
    var Last T
    init(last T) { this.Last = last }
    func Compare(x T, y T) int32 -> 0
}

func Probe(
    xs List[string],
    ys List[string?],
    optYs List[string?]?,
    box Box[string],
    boxN Box[string?],
    sl []string,
    slN []string?,
    arr [3]string,
    arrN [3]string?,
    rect [,]string,
    rectN [,]string?,
    m map[string, string],
    mN map[string, string?],
    sp Span[string],
    spN Span[string?],
    ch chan[string],
    chN chan[string?],
    seqN sequence[string?],
    cmp IComparer[string],
    cmpObj IComparer[object],
    d NativeDerived[string],
    dN NativeDerived[string?],
    pb NativePrivBox[string],
    pbN NativePrivBox[string?],
    nested List[List[string]],
    enumList IEnumerable[List[string]],
    enumArr IEnumerable[[]string],
    enumRect IEnumerable[[,]string],
    tupleList List[(string, int32)],
    pairIntStr (int32, string)
) {
` + body + "\n}\n"

        func RejectedCases() sequence[[]object] {
            yield []object{"list-nonnull-to-nullable", "    let bad List[string?] = xs", "GS0155", "xs"}
            yield []object{"list-nullable-to-nonnull", "    let bad List[string] = ys", "GS0155", "ys"}
            yield []object{"list-cast-nullable-to-nonnull", "    let bad = cast[List[string]](ys)", "GS0155", "ys"}
            yield []object{
                "list-cast-opt-nullable-to-nonnull",
                "    let bad = cast[List[string]](optYs)",
                "GS0155",
                "optYs"
            }
            yield []object{"imported-box-nonnull-to-nullable", "    let bad Box[string?] = box", "GS0155", "box"}
            yield []object{"imported-box-nullable-to-nonnull", "    let bad Box[string] = boxN", "GS0155", "boxN"}
            yield []object{"imported-call-list-mismatch", "    Sinks.TakeList(ys)", "GS0154", "ys"}
            yield []object{"imported-call-nullable-list-mismatch", "    Sinks.TakeNullableList(xs)", "GS0154", "xs"}
            yield []object{"imported-call-enum-narrowing", "    Sinks.TakeEnum(ys)", "GS0154", "ys"}
            yield []object{
                "platform-two-hop-f7",
                "    let a List[string?] = Ob.Strings()\n    let bad List[string] = a",
                "GS0155",
                "a"
            }
            yield []object{"list-enum-narrowing", "    let bad IEnumerable[string] = ys", "GS0155", "ys"}
            yield []object{"list-rolist-narrowing", "    let bad IReadOnlyList[string] = ys", "GS0155", "ys"}
            yield []object{"list-enum-object-narrowing", "    let bad IEnumerable[object] = ys", "GS0155", "ys"}
            yield []object{"list-ilist-nonnull-to-nullable", "    let bad IList[string?] = xs", "GS0155", "xs"}
            yield []object{"list-ilist-nullable-to-nonnull", "    let bad IList[string] = ys", "GS0155", "ys"}
            yield []object{"slice-nonnull-to-nullable", "    let bad []string? = sl", "GS0155", "sl"}
            yield []object{"slice-nullable-to-nonnull", "    let bad []string = slN", "GS0155", "slN"}
            yield []object{"slice-enum-narrowing", "    let bad IEnumerable[string] = slN", "GS0155", "slN"}
            yield []object{"fixed-array-nonnull-to-nullable", "    let bad [3]string? = arr", "GS0155", "arr"}
            yield []object{"fixed-array-nullable-to-nonnull", "    let bad [3]string = arrN", "GS0155", "arrN"}
            yield []object{"fixed-array-to-nullable-slice", "    let bad []string? = arr", "GS0155", "arr"}
            yield []object{"rect-array-nonnull-to-nullable", "    let bad [,]string? = rect", "GS0155", "rect"}
            yield []object{"rect-array-nullable-to-nonnull", "    let bad [,]string = rectN", "GS0155", "rectN"}
            yield []object{"map-nonnull-to-nullable", "    let bad map[string, string?] = m", "GS0155", "m"}
            yield []object{"map-nullable-to-nonnull", "    let bad map[string, string] = mN", "GS0155", "mN"}
            yield []object{"map-to-dict-mismatch", "    let bad Dictionary[string, string?] = m", "GS0155", "m"}
            yield []object{"span-nonnull-to-nullable", "    let bad Span[string?] = sp", "GS0155", "sp"}
            yield []object{"span-nullable-to-nonnull", "    let bad Span[string] = spN", "GS0155", "spN"}
            yield []object{"chan-nonnull-to-nullable", "    let bad chan[string?] = ch", "GS0155", "ch"}
            yield []object{"chan-nullable-to-nonnull", "    let bad chan[string] = chN", "GS0155", "chN"}
            yield []object{"chan-to-in-chan-mismatch", "    let bad in chan[string?] = ch", "GS0155", "ch"}
            yield []object{"sequence-narrowing", "    let bad sequence[string] = seqN", "GS0155", "seqN"}
            yield []object{"sequence-to-enum-narrowing", "    let bad IEnumerable[string] = seqN", "GS0155", "seqN"}
            yield []object{"comparer-contravariant-narrowing", "    let bad IComparer[string?] = cmp", "GS0155", "cmp"}
            yield []object{
                "comparer-object-contravariant-narrowing",
                "    let bad IComparer[string?] = cmpObj",
                "GS0155",
                "cmpObj"
            }
            yield []object{
                "native-derived-base-nonnull-to-nullable",
                "    let bad NativeBase[string?] = d",
                "GS0155",
                "d"
            }
            yield []object{
                "native-derived-base-nullable-to-nonnull",
                "    let bad NativeBase[string] = dN",
                "GS0155",
                "dN"
            }
            yield []object{
                "native-privbox-nonnull-to-nullable",
                "    let bad NativePrivBox[string?] = pb",
                "GS0490",
                "pb"
            }
            yield []object{
                "native-privbox-nullable-to-nonnull",
                "    let bad NativePrivBox[string] = pbN",
                "GS0490",
                "pbN"
            }
            yield []object{"nested-list-mismatch", "    let bad List[List[string?]] = nested", "GS0155", "nested"}
            yield []object{
                "covariant-over-invariant-list-mismatch",
                "    let bad IEnumerable[List[string?]] = enumList",
                "GS0155",
                "enumList"
            }
            yield []object{
                "list-tuple-element-mismatch",
                "    let bad List[(string?, int32)] = tupleList",
                "GS0155",
                "tupleList"
            }
            yield []object{
                "checked-downcast-nullable-enum-to-nonnull-list",
                "    let bad = cast[List[string]](Sinks.NullableSeq())",
                "GS0155",
                "Sinks.NullableSeq()"
            }
            yield []object{
                "checked-downcast-nullable-enum-to-nonnull-ilist",
                "    let bad = cast[IList[string]](Sinks.NullableSeq())",
                "GS0155",
                "Sinks.NullableSeq()"
            }
            yield []object{
                "platform-arg-preserves-declared-hierarchy-nullability",
                "    let bad IEnumerable[string] = Ob.Mixed()",
                "GS0155",
                "Ob.Mixed()"
            }
            yield []object{
                "covariant-over-invariant-array-mismatch",
                "    let bad IEnumerable[[]string?] = enumArr",
                "GS0155",
                "enumArr"
            }
            yield []object{
                "covariant-over-invariant-rect-array-mismatch",
                "    let bad IEnumerable[[,]string?] = enumRect",
                "GS0155",
                "enumRect"
            }
            yield []object{
                "string-join-slice-range-does-not-fall-back-to-params-object",
                "    let bad = string.Join(\".\", sl, 0, 1)",
                "GS0154",
                "sl"
            }
            yield []object{
                "checked-downcast-nullable-object-enum-to-nonnull-list",
                "    let objSeq IEnumerable[object?] = ys\n    let bad = cast[List[string]](objSeq)",
                "GS0155",
                "objSeq"
            }
            yield []object{
                "checked-downcast-nullable-object-enum-to-nonnull-enum",
                "    let objSeq IEnumerable[object?] = ys\n    let bad = cast[IEnumerable[string]](objSeq)",
                "GS0155",
                "objSeq"
            }
            yield []object{
                "checked-downcast-nullable-object-enum-to-nullable-list",
                "    let objSeq IEnumerable[object?] = xs\n    let bad = cast[List[string?]](objSeq)",
                "GS0155",
                "objSeq"
            }
            yield []object{
                "checked-downcast-nullable-object-slice-to-nonnull-slice",
                "    let objArr = []object?{nil}\n    let bad = cast[[]string](objArr)",
                "GS0155",
                "objArr"
            }
            yield []object{
                "checked-upcast-nullable-slice-to-nonnull-object-slice",
                "    let bad = cast[[]object](slN)",
                "GS0155",
                "slN"
            }
            yield []object{
                "checked-upcast-nonnull-slice-to-nullable-object-slice",
                "    let bad = cast[[]object?](sl)",
                "GS0155",
                "sl"
            }
            yield []object{
                "checked-upcast-array-of-list-to-array-of-nullable-enum",
                "    let listArr = []List[string]{ xs }\n    let bad = cast[[]IEnumerable[string?]](listArr)",
                "GS0155",
                "listArr"
            }
            yield []object{
                "checked-upcast-array-of-list-to-array-of-nullable-object-enum",
                "    let listArr = []List[string]{ xs }\n    let bad = cast[[]IEnumerable[object?]](listArr)",
                "GS0155",
                "listArr"
            }
            yield []object{
                "checked-upcast-nullable-list-to-nonnull-enum",
                "    let bad = cast[IEnumerable[string]](ys)",
                "GS0155",
                "ys"
            }
            yield []object{
                "as-list-nonnull-to-nullable",
                "    let bad = xs as List[string?]",
                "GS0637",
                "xs as List[string?]"
            }
            yield []object{
                "as-list-nullable-to-nonnull",
                "    let bad = ys as List[string]",
                "GS0637",
                "ys as List[string]"
            }
            yield []object{"as-slice-nonnull-to-nullable", "    let bad = sl as []string?", "GS0637", "sl as []string?"}
            yield []object{
                "as-nullable-enum-to-nonnull-list",
                "    let bad = Sinks.NullableSeq() as List[string]",
                "GS0637",
                "Sinks.NullableSeq() as List[string]"
            }
            yield []object{
                "as-nullable-enum-to-nonnull-enum",
                "    let bad = Sinks.NullableSeq() as IEnumerable[string]",
                "GS0637",
                "Sinks.NullableSeq() as IEnumerable[string]"
            }
            yield []object{
                "as-nonnull-comparer-to-nullable-comparer",
                "    let bad = cmp as IComparer[string?]",
                "GS0637",
                "cmp as IComparer[string?]"
            }
            yield []object{
                "as-nullable-object-enum-to-nonnull-list",
                "    let objSeq IEnumerable[object?] = ys\n    let bad = objSeq as List[string]",
                "GS0637",
                "objSeq as List[string]"
            }
            yield []object{
                "as-nullable-list-to-nonnull-enum",
                "    let bad = ys as IEnumerable[string]",
                "GS0637",
                "ys as IEnumerable[string]"
            }
            yield []object{
                "checked-downcast-covariant-nullable-enum-to-mutable-list",
                "    let view IEnumerable[string?] = xs\n    let bad = cast[List[string?]](view)",
                "GS0155",
                "view"
            }
            yield []object{
                "as-covariant-nullable-enum-to-mutable-list",
                "    let view IEnumerable[string?] = xs\n    let bad = view as List[string?]",
                "GS0637",
                "view as List[string?]"
            }
            yield []object{
                "checked-downcast-covariant-nullable-readonlylist-to-mutable-list",
                "    let view IReadOnlyList[string?] = xs\n    let bad = cast[List[string?]](view)",
                "GS0155",
                "view"
            }
            yield []object{
                "checked-downcast-covariant-nullable-enum-to-mutable-ilist",
                "    let view IEnumerable[string?] = xs\n    let bad = cast[IList[string?]](view)",
                "GS0155",
                "view"
            }
            yield []object{
                "checked-downcast-covariant-nullable-enum-to-mutable-array",
                "    let view IEnumerable[string?] = sl\n    let bad = cast[[]string?](view)",
                "GS0155",
                "view"
            }
            yield []object{
                "as-covariant-nullable-enum-to-mutable-array",
                "    let view IEnumerable[string?] = sl\n    let bad = view as []string?",
                "GS0637",
                "view as []string?"
            }
            yield []object{
                "checked-downcast-covariant-nullable-readonlylist-to-mutable-array",
                "    let view IReadOnlyList[string?] = sl\n    let bad = cast[[]string?](view)",
                "GS0155",
                "view"
            }
            yield []object{
                "checked-upcast-array-of-nullable-list-to-array-of-nullable-enum",
                "    let listArrN = []List[string?]{ ys }\n    let bad = cast[[]IEnumerable[string?]](listArrN)",
                "GS0155",
                "listArrN"
            }
            yield []object{
                "checked-downcast-contravariant-nonnull-comparer-to-mutable-consumer",
                "    let c = MutableConsumer[string?](nil)\n    let view IComparer[string] = c\n    let bad = cast[MutableConsumer[string]](view)",
                "GS0155",
                "view"
            }
            yield []object{
                "as-contravariant-nonnull-comparer-to-mutable-consumer",
                "    let c = MutableConsumer[string?](nil)\n    let view IComparer[string] = c\n    let bad = view as MutableConsumer[string]",
                "GS0637",
                "view as MutableConsumer[string]"
            }
            yield []object{
                "checked-downcast-contravariant-nonnull-comparer-to-wider-mutable-consumer",
                "    let c = MutableConsumer[object?](nil)\n    let view IComparer[string] = c\n    let bad = cast[MutableConsumer[object]](view)",
                "GS0155",
                "view"
            }
            yield []object{
                "checked-downcast-nested-covariant-enum-to-mutable-list",
                "    let nestedEnum = List[IEnumerable[string]]{ xs }\n    let view IEnumerable[IEnumerable[string?]] = nestedEnum\n    let bad = cast[List[IEnumerable[string?]]](view)",
                "GS0155",
                "view"
            }
            yield []object{
                "as-nested-covariant-enum-to-mutable-list",
                "    let nestedEnum = List[IEnumerable[string]]{ xs }\n    let view IEnumerable[IEnumerable[string?]] = nestedEnum\n    let bad = view as List[IEnumerable[string?]]",
                "GS0637",
                "view as List[IEnumerable[string?]]"
            }
            yield []object{
                "checked-downcast-nested-covariant-enum-to-mutable-array",
                "    let nestedEnum = []IEnumerable[string]{ xs }\n    let view IEnumerable[IEnumerable[string?]] = nestedEnum\n    let bad = cast[[]IEnumerable[string?]](view)",
                "GS0155",
                "view"
            }
            yield []object{
                "checked-downcast-nested-contravariant-in-covariant-to-mutable-list",
                "    let nestedCmp = List[IComparer[string?]]{ StringComparer.Ordinal }\n    let view IEnumerable[IComparer[string]] = nestedCmp\n    let bad = cast[List[IComparer[string]]](view)",
                "GS0155",
                "view"
            }
            yield []object{
                "as-nested-contravariant-in-covariant-to-mutable-list",
                "    let nestedCmp = List[IComparer[string?]]{ StringComparer.Ordinal }\n    let view IEnumerable[IComparer[string]] = nestedCmp\n    let bad = view as List[IComparer[string]]",
                "GS0637",
                "view as List[IComparer[string]]"
            }
            yield []object{
                "checked-downcast-covariant-nullable-enum-to-mutable-mixed-class",
                "    let mixed = MixedConsumer[string, int32]()\n    let view IEnumerable[string?] = mixed\n    let bad = cast[MixedConsumer[string?, int32]](view)",
                "GS0155",
                "view"
            }
            yield []object{
                "as-covariant-nullable-enum-to-mutable-mixed-class",
                "    let mixed = MixedConsumer[string, int32]()\n    let view IEnumerable[string?] = mixed\n    let bad = view as MixedConsumer[string?, int32]",
                "GS0637",
                "view as MixedConsumer[string?, int32]"
            }
            yield []object{
                "checked-downcast-covariant-delegate-enum-to-mutable-readers",
                "    let readers = Readers[string]()\n    let view IEnumerable[() -> string?] = readers\n    let bad = cast[Readers[string?]](view)",
                "GS0155",
                "view"
            }
            yield []object{
                "as-covariant-delegate-enum-to-mutable-readers",
                "    let readers = Readers[string]()\n    let view IEnumerable[() -> string?] = readers\n    let bad = view as Readers[string?]",
                "GS0637",
                "view as Readers[string?]"
            }
            yield []object{
                "checked-downcast-covariant-delegate-enum-to-mutable-list",
                "    let readers = Readers[string]()\n    let view IEnumerable[() -> string?] = readers\n    let bad = cast[List[() -> string?]](view)",
                "GS0155",
                "view"
            }
        }
    }
}
