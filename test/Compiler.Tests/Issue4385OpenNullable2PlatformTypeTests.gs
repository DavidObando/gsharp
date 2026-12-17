package GSharp.Compiler.Tests

import System
import System.IO
import System.Text
import Xunit

/// Issue #4385 / ADR-0193: an in-scope unconstrained (or unknown-kind:
/// `notnull`, interface-only) type parameter substituted into an imported
/// `[Nullable(2)]` open slot binds as the platform type `U!`.
class Issue4385OpenNullable2PlatformTypeTests {
    @Fact
    func OpenNullable2_OverUnconstrainedTypeParameter_ChecksReferenceAndAllowsValueTypes() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.CompileCSharp(`#nullable enable
namespace Imports4385;
public interface ITagged { string Tag { get; } }
public sealed class Box<T> {
    private readonly T? _value;
    public Box(T? value) { _value = value; }
    public T? MaybeGet() => _value;
    public void ReadOut(out T? value) { value = _value; }
}
`, "Imports4385")
        let source = `import Imports4385
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

struct Pair {
    var A int32
}

class TaggedItem : ITagged {
    prop Tag string { get; }
    init(tag string) { Tag = tag }
}

struct TaggedStruct : ITagged {
    var Code int32
    prop Tag string -> "S" + Code.ToString()
}

func FirstRequired[U](xs IEnumerable[U]) U -> xs.FirstOrDefault()

func FirstNotNullConstraint[U notnull](xs IEnumerable[U]) U -> xs.FirstOrDefault()

func FirstInterfaceConstraint[U ITagged](xs IEnumerable[U]) U -> xs.FirstOrDefault()

func FirstExplicitBang[U](xs IEnumerable[U]) U -> xs.FirstOrDefault()!!

func FirstIsNil[U](xs IEnumerable[U]) bool {
    let x = xs.FirstOrDefault()
    return x == nil
}

func FirstCoalesce[U](xs IEnumerable[U], fallback U) U {
    let x = xs.FirstOrDefault()
    return x ?? fallback
}

func FirstNullCond[U](xs IEnumerable[U]) string? {
    let x = xs.FirstOrDefault()
    return x?.ToString()
}

func FirstIfLet[U](xs IEnumerable[U]) string {
    if let v = xs.FirstOrDefault() {
        return "GOT:" + v.ToString()
    }
    return "NONE"
}

func FirstPatterns[U](xs IEnumerable[U]) string {
    let x = xs.FirstOrDefault()
    let isStr = x is string
    let isObj = x is {}
    let isNil = x is nil
    return "${isStr}/${isObj}/${isNil}"
}

func FindRequired[U](xs List[U], match Predicate[U]) U -> xs.Find(match)

func ImmutableFirstRequired[U](xs ImmutableArray[U]) U -> xs.FirstOrDefault()

func TryGetOrFallback[K notnull, V](dict Dictionary[K, V], key K, fallback V) V {
    if dict.TryGetValue(key, out var val) {
        return val
    }
    return fallback
}

func ReadOutCoalesce[U](box Box[U], fallback U) U {
    box.ReadOut(out var v)
    return v ?? fallback
}

func BoxMaybeRequired[U](box Box[U]) U -> box.MaybeGet()

func FirstStructConstrained[U struct](xs IEnumerable[U]) U -> xs.FirstOrDefault()

let sb = System.Text.StringBuilder()
sb.Append(FirstRequired[string]([]string{"hi"})).Append("|")
sb.Append(FirstRequired[int32]([]int32{})).Append("|")
sb.Append(FirstRequired[Pair]([]Pair{}).A).Append("|")
sb.Append(FirstNotNullConstraint[int32]([]int32{})).Append("|")
sb.Append(FirstInterfaceConstraint[TaggedStruct]([]TaggedStruct{}).Tag).Append("|")
sb.Append(FirstIsNil[string]([]string{})).Append("|")
sb.Append(FirstIsNil[int32]([]int32{})).Append("|")
sb.Append(FirstCoalesce[string]([]string{}, "fb")).Append("|")
sb.Append(FirstCoalesce[int32]([]int32{}, 42)).Append("|")
sb.Append(FirstExplicitBang[int32]([]int32{})).Append("|")
sb.Append(FirstNullCond[string]([]string{}) ?? "NIL").Append("|")
sb.Append(FirstNullCond[int32]([]int32{}) ?? "NIL").Append("|")
sb.Append(FirstIfLet[string]([]string{})).Append("|")
sb.Append(FirstIfLet[string]([]string{"ok"})).Append("|")
sb.Append(FirstIfLet[int32]([]int32{})).Append("|")
sb.Append(FirstPatterns[string]([]string{})).Append("|")
sb.Append(FirstPatterns[string]([]string{"ok"})).Append("|")
sb.Append(FirstPatterns[int32]([]int32{})).Append("|")
sb.Append(FindRequired[int32](List[int32]{}, (x int32) -> x == 1)).Append("|")
sb.Append(ImmutableFirstRequired[int32](ImmutableArray[int32].Empty)).Append("|")
sb.Append(TryGetOrFallback[string, int32](Dictionary[string, int32](), "missing", 9)).Append("|")
sb.Append(ReadOutCoalesce[string](Box[string](nil), "fb2")).Append("|")
sb.Append(ReadOutCoalesce[int32](Box[int32](0), 77)).Append("|")
sb.Append(FirstStructConstrained[int32]([]int32{})).Append("|")

try {
    let _ = FirstRequired[string]([]string{})
    sb.Append("NO_THROW_1|")
} catch (e NullReferenceException) {
    sb.Append(if e.Message.Contains("was nil") && e.Message.Contains("U!") { "ATTR_1|" } else { "BAD_1:" + e.Message + "|" })
}

try {
    let _ = FirstNotNullConstraint[string]([]string{})
    sb.Append("NO_THROW_2|")
} catch (e NullReferenceException) {
    sb.Append(if e.Message.Contains("was nil") && e.Message.Contains("U!") { "ATTR_2|" } else { "BAD_2|" })
}

try {
    let _ = FirstInterfaceConstraint[TaggedItem]([]TaggedItem{})
    sb.Append("NO_THROW_3|")
} catch (e NullReferenceException) {
    sb.Append(if e.Message.Contains("was nil") && e.Message.Contains("U!") { "ATTR_3|" } else { "BAD_3|" })
}

try {
    let _ = FindRequired[string](List[string](), (s string) -> s.Length > 0)
    sb.Append("NO_THROW_4|")
} catch (e NullReferenceException) {
    sb.Append(if e.Message.Contains("was nil") && e.Message.Contains("U!") { "ATTR_4|" } else { "BAD_4|" })
}

try {
    let _ = BoxMaybeRequired[string](Box[string](nil))
    sb.Append("NO_THROW_5")
} catch (e NullReferenceException) {
    sb.Append(if e.Message.Contains("was nil") && e.Message.Contains("U!") { "ATTR_5" } else { "BAD_5" })
}

Console.Write(sb.ToString())
`
        let (code, diagnostics) = fixture.TryCompile(source, "Probe4385", true, "/warnaserror+", "/r:" + library)
        Assert.True(code == 0, diagnostics)
        let app = Path.Combine(fixture.Directory, "Probe4385.dll")
        IlVerifier.Verify(app, []string{library})
        let expected = "hi|0|0|0|S0|True|False|fb|0|0|NIL|0|NONE|GOT:ok|GOT:0|False/False/True|True/True/False|False/True/False|0|0|9|fb2|0|0|ATTR_1|ATTR_2|ATTR_3|ATTR_4|ATTR_5"
        Assert.Equal(Encoding.UTF8.GetBytes(expected), fixture.RunBytes(app))
    }

    @Fact
    func OpenNullable2_ClassConstrainedStillStatedNullable_RejectsDirectNonNullReturn() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = `import System.Collections.Generic
import System.Linq

func FirstClass[T class](xs IEnumerable[T]) T -> xs.FirstOrDefault()
`
        let (code, diagnostics) = fixture.TryCompile(source, "Probe4385Class", false)
        Assert.NotEqual(0, code)
        Assert.Contains("(4,50,4,69): error GS0155: Cannot convert type 'T?' to 'T'.", diagnostics)
    }
}
