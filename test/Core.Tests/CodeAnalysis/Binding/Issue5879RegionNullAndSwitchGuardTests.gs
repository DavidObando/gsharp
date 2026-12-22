// <copyright file="Issue5879RegionNullAndSwitchGuardTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Tests
import System.Collections.Generic
import System.Linq
import Xunit

class Issue5879RegionNullAndSwitchGuardTests {
    @Fact
    func NullPreservation_DistinguishesEnumStructAndReferenceConstraints() {
        let parameter = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        parameter.ClassConstraint = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(System.Enum),
            NullabilityFreeReason.ResolvedTypeName
        )
        parameter.HasValueTypeConstraint = true
        Assert.False(Conversion.PreservesNull(TypeSymbol.Null, parameter))
        let reference = TypeParameterSymbol("R", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        reference.HasReferenceTypeConstraint = true
        Assert.True(Conversion.PreservesNull(TypeSymbol.Null, reference))
    }

    @Theory
    @MemberData("Rows")
    func RegionEffects_PreserveOnlySafeNarrowings(name string, source string, rejected bool) {
        let result = EmittedOracle.Evaluate(source)
        if rejected {
            let diagnostic = Assert.Single(result.Diagnostics)
            Assert.Equal("GS0158", diagnostic.Id)
            Assert.Equal(source.LastIndexOf("Length"), diagnostic.Location.Span.Start)
            Assert.Equal("Length", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
        } else {
            Assert.Empty(result.Diagnostics)
            Assert.Equal("2", result.ValueText)
        }
    }

    shared {
        public func Rows() IEnumerable[[]object] {
            yield []object{"concurrent_dictionary_generic_key", `import System.Collections.Concurrent
class SyncMap[K, V any] {
    private var items ConcurrentDictionary[K, V]
    init() { items = ConcurrentDictionary[K, V]() }
    func Store(key K, value V) { items[key] = value }
    func Read(key K) V -> items[key]
}
func Probe() int32 {
    let items = SyncMap[string, int32]()
    items.Store("key", 2)
    return items.Read("key")
}
Probe()
`, false}
            for pattern in[]string{
                "cast[object?](nil)",
                "cast[C?](nil)",
                "cast[int32?](nil)",
                "cast[object?](cast[string?](nil))",
                "cast[object?](default(int32?))",
                "default(C)",
                "default(string?)"
            } {
                yield []object{
                    pattern,
                    Loop(
                        "let matches = value is (" +
                            pattern +
                            ")\n        if value is (" +
                            pattern +
                            ") { } else { return -1 }"
                    ),
                    false
                }
            }
            for declaration in[]string{
                "const Local C? = nil",
                "const Local string? = nil",
                "const Local C? = default(C)",
                "const Local int32? = default(int32?)",
                "const Local object? = cast[object?](nil)",
                "const First C? = nil\n        const Local = First",
                "const First C? = nil\n        const Local C? = cast[C?](First)",
                "const Local C? = default"
            } {
                yield []object{
                    declaration,
                    Loop(
                        declaration +
                            "\n        let matches = value is (Local)\n        if value is (Local) { } else { return -1 }"
                    ),
                    false
                }
            }
            yield []object{
                "nested_const",
                Loop(
                    "const Local C? = nil\n        for var j = 0; j < 1; j++ {\n            let matches = value is (Local)\n            if value is (Local) { } else { return -1 }\n        }"
                ),
                false
            }
            for negated in[]string{
                "if !(value is nil) { return -1 }",
                "if !((value is nil)) { return -1 }",
                "if value !is nil { return -1 }",
                "if value is not nil { return -1 }",
                "if !(value is not nil) { } else { return -1 }",
                "if value !is not nil { } else { return -1 }",
                "if !(value is (nil)) { return -1 }",
                "if value is not (nil) { return -1 }",
                "if !(value is (cast[object?](nil))) { return -1 }",
                "if value is not (cast[object?](nil)) { return -1 }",
                "if value !is (cast[object?](nil)) { return -1 }",
                "const Local C? = nil\n        if !(value is (Local)) { return -1 }",
                "const Local C? = nil\n        if value is not (Local) { return -1 }",
                "const Local C? = nil\n        if value !is (Local) { return -1 }",
                "const Local C? = nil\n        if !(value is (Local)) || (value is 1.5) { return -1 }",
                "if !(value is string) { } else { return -1 }",
                "if !(value is string s) { } else { return -1 }",
                "if value !is string s { } else { return -1 }",
                "if value is not string s { } else { return -1 }",
                "if !(value is var v) { return -1 }",
                "if !(value is _) { return -1 }",
                "if !(value is {}) { } else { return -1 }",
                "if value is not {} { } else { return -1 }",
                "if !(value is nil or string) { return -1 }",
                "if !(value is not nil and string) { } else { return -1 }",
                "if !(value is string s and { Length: 2 }) { } else { return -1 }",
                "if !(value is C { }) { } else { return -1 }",
                "if (value is nil) == false { return -1 }",
                "if (value is not nil) == true { return -1 }",
                "if !((value is nil) && (value is not string)) { return -1 }",
                "if !((value is nil) || (value is string)) { return -1 }",
                "let matches = !(value is nil)\n        if matches { return -1 }",
                "let matches = value is nil\n        if !matches { return -1 }",
                "switch value { case _ when !(value is nil) { return -1 } default { } }"
            } {
                yield []object{"negated_safe_" + negated, Loop(negated), false}
            }
            for unsafePattern in[]string{
                "if !(value is 0) { }",
                "if value is not 0 { }",
                "if !(value is (cast[object?](0))) { }",
                "const Local int32 = 0\n        if !(value is (Local)) { }",
                "if !(value is nil or 0) { }",
                "if !(value is not nil and 0) { }",
                "let xs = []int32{1}\n        if !(xs is [1]) { }"
            } {
                yield []object{"negated_unsafe_" + unsafePattern, Loop(unsafePattern, true), true}
            }
            yield []object{
                "negated_unsafe_property_pattern_getter",
                Loop("if !(value is Prober { Flag: 1 }) { }", true).Replace(
                    "class C {}",
                    "class C {}\nclass Prober {\n    var Callback () -> void\n    prop Flag int32 { get { Callback() return 1 } }\n}"
                ),
                true
            }
            yield []object{"relational_equality_subject_conversion_on_ref", `class Target {}
class Source { var Callback () -> void }
func operator implicit(src Source) Target { src.Callback() return Target() }
func operator ==(left Target, right Target) bool -> false
func operator !=(left Target, right Target) bool -> true
func Read(ref text string?, src Source, target Target) int32 {
    if text == nil { return 0 }
    for var i = 0; i < 2; i++ {
        let length = text.Length
        if !(src is == target) { }
        if i == 1 { return length }
    }
    return 0
}
func Probe() int32 {
    var text string? = "ok"
    let src = Source{Callback: () -> { text = nil }}
    return Read(ref text, src, Target())
}
Probe()
`, true}
            for hiddenBody in[]string{
                "if items is DerivedList and var DerivedList { let c = items.Count }",
                "const DerivedList C? = nil\n        if items is DerivedList { let c = items.Count }",
                "const DerivedList C? = nil\n        if items is DerivedList {} { let c = items.Count }",
                "const DerivedList C? = nil\n        for var j = 0; j < 1; j++ {\n            if items is DerivedList { let c = items.Count }\n        }",
                "const DerivedList C? = nil\n        for var j = 0; j < 1; j++ {\n            if items is DerivedList matched { let c = items.Count }\n        }"
            } {
                yield []object{"hidden_count_" + hiddenBody, HiddenCount(hiddenBody), true}
            }
            for basePattern in[]string{
                "if value is Derived d and Base and { Flag: 1 } { }",
                "if cast[Derived](value) is Base and { Flag: 1 } { }"
            } {
                yield []object{"hidden_base_flag_" + basePattern, `open class Base {
    var Callback () -> void
    prop Flag int32 { get { Callback() return 1 } }
}
class Derived : Base {
    var Flag int32 = 1
}
func Read() int32 {
    var text string? = "ok"
    let clear = () -> { text = nil }
    let derived = Derived{Callback: clear}
    let value object = derived
    if text == nil { return 0 }
    for var i = 0; i < 2; i++ {
        let length = text.Length
        PATTERN
        if i == 1 { return length }
    }
    return 0
}
Read()
`.Replace("PATTERN", basePattern), true}
            }
            for declaration in[]string{
                "var Local C? = nil\n        Local = replacement",
                "const First C? = nil\n        var Local = First\n        Local = replacement",
                "let Local C? = nil"
            } {
                yield []object{declaration, Loop(declaration + "\n        let matches = value is (Local)", true), true}
            }
            yield []object{
                "cast_operand_effect",
                "func Pass(clear () -> void) object? { clear() return nil }\n" +
                    Loop("let converted = cast[object?](Pass(clear))", true),
                true
            }
            yield []object{"boxed_zero_is_not_null", Loop("let matches = value is (cast[object?](0))", true), true}
            for inLoop in[]bool{false, true} {
                for conversion in[]string{"cast[string](Chars)", "cast[object?](cast[string](Chars))"} {
                    yield []object{"null_chars_${inLoop}_${conversion}", NullChars(conversion, inLoop), true}
                }
            }
            yield []object{"null_chars_boxing", NullChars("cast[object?](Chars)", false, false), false}
            yield []object{"local_null_chars_boxing", NullChars("cast[object?](Chars)", true, false), false}
            yield []object{
                "boxed_null_chars_cast",
                NullChars("cast[string](cast[object?](Chars))", false, false),
                false
            }
            yield []object{"method_type_parameter_collision", GenericDefault(false), true}
            yield []object{"owner_type_parameter_collision", GenericDefault(true), true}
            yield []object{"unrelated_generic_default", GenericDefault(false, false), false}
            for source in[]string{
                "func Pass(value int32?) int32? -> value\nfunc Probe() int32 { const N int32? = default(int32?) return if Pass(N).HasValue { -1 } else { 2 } }\nProbe()"
            } {
                yield []object{"nullable_constant_" + source, source, false}
            }
            yield []object{
                "user_defined_explicit_cast",
                "class Source { var Callback () -> void }\nfunc operator explicit(src Source) int64 { src.Callback() return 1 }\n" +
                    Loop("let converted = cast[int64](src)", true).Replace(
                        "    if text == nil",
                        "    let src = Source{Callback: clear}\n    if text == nil"
                    ),
                true
            }
            for arms in[]string{
                "case _ when { action = mutate false } { action = noop noop() }",
                "case _ when { action = mutate false } { action = noop noop() }\n        case _ when { action() false } { }",
                "default { action() }\n        case _ when { action = mutate false } { action = noop noop() }",
                "default { action() return text.Length }\n        case 1 when { action = mutate false } { action = noop noop() }\n        case 2 when { action = noop false } { action = noop noop() }"
            } {
                if !arms.Contains("text.Length") {
                    yield []object{"finally_" + arms, Switch(arms, true), true}
                    yield []object{
                        "safe_finally_" + arms,
                        Switch(arms.Replace("action = mutate", "action = noop"), true, true).Replace(
                            "\"safe\"",
                            "\"ok\""
                        ),
                        false
                    }
                }
                yield []object{"straight_" + arms, Switch(arms, false), true}
                yield []object{
                    "safe_straight_" + arms,
                    Switch(arms.Replace("action = mutate", "action = noop"), false).Replace("\"safe\"", "\"ok\""),
                    false
                }
            }
        }

        private func GenericDefault(inType bool, rejected bool = true) string {
            let source = NullChars(
                if rejected {
                    "default(T)"
                } else {
                    "default(C)"
                },
                false,
                rejected
            ).Replace("class C {}", "class C {}\nclass T {}")
            return if inType {
                source
                    .Replace("func Read(", "class Container[T] { shared { func Read(")
                    .Replace("\nRead(nil", "\n} }\nContainer[int32].Read(nil")
            } else {
                source.Replace("func Read(", "func Read[T](").Replace("Read(nil", "Read[int32](nil")
            }
        }

        private func HiddenCount(body string) string -> `import System.Collections.Generic
class C {}
class DerivedList : List[int32] {
    var Callback () -> void
    prop Count int32 { get { Callback() return 0 } }
}
func Read() int32 {
    var text string? = "ok"
    let clear = () -> { text = nil }
    let items List[int32] = DerivedList{Callback: clear}
    if text == nil { return 0 }
    for var i = 0; i < 2; i++ {
        let length = text.Length
        BODY
        if i == 1 { return length }
    }
    return 0
}
Read()
`.Replace("BODY", body)

        private func NullChars(conversion string, inLoop bool, rejected bool = true) string {
            let declaration = if inLoop {
                "const Chars = EntryChars\n        "
            } else {
                "const Chars []?char = nil\n        "
            }
            return Loop(
                (
                    if inLoop {
                        declaration
                    } else {
                        ""
                    }
                ) +
                    "let matches = target is (" +
                    conversion +
                    ")",
                rejected
            )
                .Replace(
                    "class C {}",
                    "class C {}\nclass Matcher {\n    var Callback () -> void\n    override func Equals(other object?) bool { Callback() return false }\n    override func GetHashCode() int32 -> 0\n}"
                )
                .Replace(
                    "    if text == nil",
                    "    let target object = Matcher{Callback: clear}\n    " +
                        (
                            if inLoop {
                                "const EntryChars []?char = nil\n        "
                            } else {
                                declaration
                            }
                        ) +
                        "if text == nil"
                )
        }

        private func Loop(body string, rejected bool = false) string -> `class C {}
func Read(value object?PARAMETER) int32 {
    var text string? = "ok"
    let clear = () -> { text = nil }
    if text == nil { return 0 }
    for var i = 0; i < COUNT; i++ {
        READ
        BODY
        RETURN
    }
    return 0
}
Read(nilARGUMENT)
`.Replace(
                "READ",
                if rejected {
                    "let length = text.Length"
                } else {
                    ""
                }
            ).Replace(
                "BODY",
                body
            ).Replace(
                "PARAMETER",
                if rejected {
                    ", replacement C"
                } else {
                    ""
                }
            ).Replace(
                "ARGUMENT",
                if rejected {
                    ", C()"
                } else {
                    ""
                }
            ).Replace(
                "COUNT",
                if rejected {
                    "2"
                } else {
                    "1"
                }
            ).Replace(
                "RETURN",
                if rejected {
                    "if i == 1 { return length }"
                } else {
                    "return text.Length"
                }
            )

        private func Switch(arms string, inFinally bool, externalNoop bool = false) string {
            let useExternal = externalNoop || !inFinally
            var body = `let mutate = func() { text = nil }
        let noop = func() { }
        var action (() -> void) = noop
        switch x { ARMS }
        action()`.Replace("ARMS", arms)
            if useExternal {
                body = body.Replace("let noop = func() { }", "")
            }
            let region = if inFinally {
                "try { goto Done }\n    finally {\n        " + body + "\n    }\nDone:"
            } else {
                body
            }
            return `func Run(x int32NOOP) int32 {
    var text string? = nil
    text = "safe"
    REGION
    TAIL
}
Run(1ARGUMENT)
`.Replace(
                    "REGION",
                    region
                ).Replace(
                    "TAIL",
                    if arms.Contains("text.Length") {
                        "return 2"
                    } else {
                        "return text.Length"
                    }
                ).Replace(
                    "NOOP",
                    if useExternal {
                        ", noop () -> void"
                    } else {
                        ""
                    }
                ).Replace(
                    "ARGUMENT",
                    if useExternal {
                        ", func() { }"
                    } else {
                        ""
                    }
                )
        }
    }
}
