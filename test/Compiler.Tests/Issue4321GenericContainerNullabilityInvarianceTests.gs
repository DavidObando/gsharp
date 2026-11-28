package GSharp.Compiler.Tests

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
        let runtimeReferences = RuntimeReferences()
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
        let runtimeReferences = RuntimeReferences()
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
    Console.Write(nonNullOptList.Count.ToString())
}`
        let dll = fixture.Compile(
            source,
            "Controls4321",
            executable: true,
            []string{"/r:" + contract}.Concat(runtimeReferences.Select((path string) -> "/r:" + path)).ToArray()
        )
        IlVerifier.Verify(dll, runtimeReferences.Concat([]string{contract}))
        Assert.Equal(Encoding.UTF8.GetBytes("2|2|2|2|1|1|0|0|1|d,e|2|2|2"), fixture.RunBytes(dll))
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

    public static class Sinks
    {
        public static void TakeList(List<string> xs) { }
        public static void TakeNullableList(List<string?> xs) { }
        public static void TakeEnum(IEnumerable<string> xs) { }
    }

#nullable disable
    public static class Ob
    {
        public static List<string> Strings() => new List<string> { "x", null };
    }
}`

        private func RuntimeReferences()[]string -> Directory
            .GetFiles(Path.GetDirectoryName(typeof(object).Assembly.Location)!!, "*.dll")
            .OrderBy((path string) -> path, StringComparer.Ordinal)
            .ToArray()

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
    tupleList List[(string, int32)]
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
        }
    }
}
