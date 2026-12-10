// <copyright file="Issue6393ByValueRefStructEscapeTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.Tests.Fixtures
import System
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Emit
import System.Runtime.CompilerServices
import Xunit

/// Issue #6393: native by-value ref struct return and field/parameter store escape checks.
open class Issue6393ByValueRefStructEscapeTests {
    @Fact
    func Issue6354_ClosedFirstArgumentReceiverMutation_StillReportsGS0219() {
        const source = `package ReproClosedFirstArgEscape
import System

func Taint(ref s readonly span[byte], other readonly span[byte], obj object) object {
    s = other
    return obj
}

func LeakBoxed(safe readonly span[byte], scoped other readonly span[byte], obj object) readonly span[byte] {
    var s = safe
    let f Func[int32, bool] = Taint(&s, other, obj).Equals
    let _ = f(1)
    return s
}

func LeakRef(safe readonly span[byte], scoped other readonly span[byte], obj object) readonly span[byte] {
    var s = safe
    let f Func[string, bool] = Taint(&s, other, obj).Equals
    let _ = f("x")
    return s
}`
        let diagnostics = Bind(source).Where((d Diagnostic) -> d.Id == "GS0219").ToImmutableArray()
        let firstReturnStart = source.IndexOf("return s", StringComparison.Ordinal) + "return ".Length
        let secondReturnStart = source.LastIndexOf("return s", StringComparison.Ordinal) + "return ".Length
        Assert.Equal(2, diagnostics.Length)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Location.Span.Start == firstReturnStart)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Location.Span.Start == secondReturnStart)
    }

    @Fact
    func Issue6393_Repro_PickAndHolderChange_ReportGS0219() {
        const source = `package ReproScopedByValue

func Pick(safe readonly span[byte], scoped other readonly span[byte], flag bool) readonly span[byte] {
    return if flag { safe } else { other }
}

ref struct Holder {
    var Data readonly span[byte]
    func Change(scoped next readonly span[byte]) readonly span[byte] {
        this.Data = next
        return this.Data
    }
}`
        let diagnostics = Bind(source).Where((d Diagnostic) -> d.Id == "GS0219").ToImmutableArray()
        Assert.Equal(2, diagnostics.Length)
        Assert.Contains(
            diagnostics,
            (d Diagnostic) -> d.Location.Span.Start == source.IndexOf("if flag", StringComparison.Ordinal)
        )
        Assert.Contains(
            diagnostics,
            (d Diagnostic) -> d.Location.Span.Start == source.LastIndexOf("next", StringComparison.Ordinal)
        )
    }

    @Theory
    @InlineData("conditional-if", `package P
func Pick(safe readonly span[byte], scoped other readonly span[byte], flag bool) readonly span[byte] {
    return if flag { safe } else { other }
}`)
    @InlineData("conditional-ternary", `package P
func Pick(safe readonly span[byte], scoped other readonly span[byte], flag bool) readonly span[byte] {
    return flag ? safe : other
}`)
    @InlineData("block-expression", `package P
func Pick(scoped other readonly span[byte]) readonly span[byte] {
    return {
        let local = other
        local
    }
}`)
    @InlineData("block-expression-conditional-partial-overwrite", `package P
func Pick(safe readonly span[byte], scoped other readonly span[byte], flag bool) readonly span[byte] {
    return {
        var s = other
        if flag {
            s = safe
        }
        s
    }
}`)
    @InlineData("switch-expression", `package P
func Pick(safe readonly span[byte], scoped other readonly span[byte], mode int32) readonly span[byte] {
    return switch mode {
        case 0: safe
        default: other
    }
}`)
    @InlineData("if-let-expression", `package P
func Pick(safe readonly span[byte], scoped other readonly span[byte], opt int32?) readonly span[byte] {
    return if let v = opt { other } else { safe }
}`)
    @InlineData("struct-literal-return", `package P
ref struct Holder {
    var Data readonly span[byte]
}
func Wrap(scoped other readonly span[byte]) Holder {
    return Holder{ Data: other }
}`)
    @InlineData("slice-range-return", `package P
func Tail(scoped other readonly span[byte]) readonly span[byte] {
    return other[1..3]
}`)
    @InlineData("stackalloc-direct-return", `package P
func Make() span[byte] {
    return stackalloc [4]byte
}`)
    @InlineData("stackalloc-conditional-return", `package P
func Make(safe span[byte], flag bool) span[byte] {
    return if flag { safe } else { stackalloc [4]byte }
}`)
    @InlineData("stackalloc-local-slice-return", `package P
func Make() readonly span[byte] {
    let buf = stackalloc [4]byte
    return buf[1..3]
}`)
    @InlineData("local-reassigned-to-scoped", `package P
func Pick(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = safe
    s = other
    return s
}`)
    @InlineData("local-conditionally-reassigned-to-scoped", `package P
func Pick(safe readonly span[byte], scoped other readonly span[byte], flag bool) readonly span[byte] {
    var s = safe
    if flag {
        s = other
    }
    return s
}`)
    @InlineData("local-partially-overwritten-with-safe", `package P
func Pick(safe readonly span[byte], scoped other readonly span[byte], flag bool) readonly span[byte] {
    var s = other
    if flag {
        s = safe
    }
    return s
}`)
    @InlineData("local-loop-reassigned-to-scoped", `package P
func Pick(safe readonly span[byte], scoped other readonly span[byte], n int32) readonly span[byte] {
    var s = safe
    for var i = 0; i < n; i++ {
        s = other
    }
    return s
}`)
    @InlineData("local-holder-field-mutated-then-returned", `package P
ref struct Holder {
    var Data readonly span[byte]
}
func Pick(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var h = Holder{ Data: safe }
    h.Data = other
    return h.Data
}`)
    @InlineData("local-holder-method-mutated-then-returned", `package P
ref struct Holder {
    var Data readonly span[byte]
    func SetData(next readonly span[byte]) {
        this.Data = next
    }
}
func Pick(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var h = Holder{ Data: safe }
    h.SetData(other)
    return h.Data
}`)
    @InlineData("this-field-store-void-method", `package P
ref struct Holder {
    var Data readonly span[byte]
    func Change(scoped next readonly span[byte]) {
        this.Data = next
    }
}`)
    @InlineData("bare-field-store-void-method", `package P
ref struct Holder {
    var Data readonly span[byte]
    func Change(scoped next readonly span[byte]) {
        Data = next
    }
}`)
    @InlineData("ref-holder-whole-reassignment", `package P
ref struct Holder {
    var Data readonly span[byte]
}
func Replace(ref h Holder, scoped next readonly span[byte]) {
    h = Holder{ Data: next }
}`)
    @InlineData("this-auto-property-store", `package P
ref struct Holder {
    prop Data readonly span[byte] { get; set; }
    func Change(scoped next readonly span[byte]) {
        this.Data = next
    }
}`)
    @InlineData("this-custom-property-setter-store", `package P
ref struct Holder {
    var data readonly span[byte]
    prop Data readonly span[byte] {
        get { return this.data }
        set { this.data = value }
    }
    func Change(scoped next readonly span[byte]) {
        this.Data = next
    }
}`)
    @InlineData("this-indexer-setter-store", `package P
ref struct Holder {
    var data readonly span[byte]
    prop this[i int32] readonly span[byte] {
        get { return this.data }
        set { this.data = value }
    }
    func Change(scoped next readonly span[byte]) {
        this[0] = next
    }
}`)
    @InlineData("constructor-this-field-store", `package P
ref struct Holder {
    var Data readonly span[byte]
    init(scoped next readonly span[byte]) {
        this.Data = next
    }
}`)
    @InlineData("this-method-call-with-scoped-arg", `package P
ref struct Holder {
    var Data readonly span[byte]
    func SetData(next readonly span[byte]) {
        this.Data = next
    }
    func Change(scoped next readonly span[byte]) {
        this.SetData(next)
    }
}`)
    @InlineData("out-parameter-store", `package P
func Store(out dst readonly span[byte], scoped next readonly span[byte]) {
    dst = next
}`)
    @InlineData("scoped-out-parameter-store", `package P
func Store(scoped out dst readonly span[byte], scoped next readonly span[byte]) {
    dst = next
}`)
    @InlineData("ref-parameter-store", `package P
func Store(ref dst readonly span[byte], scoped next readonly span[byte]) {
    dst = next
}`)
    @InlineData("scoped-ref-parameter-store", `package P
func Store(scoped ref dst readonly span[byte], scoped next readonly span[byte]) {
    dst = next
}`)
    @InlineData("ref-holder-field-store", `package P
ref struct Holder {
    var Data readonly span[byte]
}
func Mutate(ref h Holder, scoped next readonly span[byte]) {
    h.Data = next
}`)
    @InlineData("ref-holder-property-store", `package P
ref struct Holder {
    prop Data readonly span[byte] { get; set; }
}
func Mutate(ref h Holder, scoped next readonly span[byte]) {
    h.Data = next
}`)
    @InlineData("ref-holder-call-receiver-mutation", `package P
ref struct Holder {
    var Data readonly span[byte]
    func SetData(next readonly span[byte]) {
        this.Data = next
    }
}
func Mutate(ref h Holder, scoped next readonly span[byte]) {
    h.SetData(next)
}`)
    @InlineData("call-out-parameter-escape", `package P
func Copy(out dst readonly span[byte], src readonly span[byte]) {
    dst = src
}
func Bad(out dst readonly span[byte], scoped next readonly span[byte]) {
    Copy(out dst, next)
}`)
    @InlineData("ref-local-alias-to-this-field-store", `package P
ref struct Holder {
    var Data readonly span[byte]
    func Change(scoped next readonly span[byte]) {
        var ref alias = this.Data
        alias = next
    }
}`)
    @InlineData("ref-local-alias-to-out-param-store", `package P
func Store(out dst readonly span[byte], scoped next readonly span[byte]) {
    dst = u8"init"
    var ref alias = dst
    alias = next
}`)
    @InlineData("property-getter-returns-stackalloc", `package P
ref struct Holder {
    prop Bad readonly span[byte] {
        get {
            let buf = stackalloc [4]byte
            return buf
        }
    }
}`)
    @InlineData("indexer-getter-returns-conditional-stackalloc", `package P
ref struct Holder {
    var Data readonly span[byte]
    prop this[i int32] readonly span[byte] {
        get {
            return if i == 0 { this.Data } else { stackalloc [4]byte }
        }
    }
}`)
    @InlineData("local-function-trailing-expression-return", `package P
func Outer() {
    let pick = func(scoped other readonly span[byte]) readonly span[byte] {
        other
    }
}`)
    @InlineData("local-function-conditional-return", `package P
func Outer() {
    let pick = func(safe readonly span[byte], scoped other readonly span[byte], flag bool) readonly span[byte] {
        return if flag { safe } else { other }
    }
}`)
    @InlineData("arrow-lambda-stackalloc-return", `package P
func Outer() {
    let make = (flag bool) -> if flag { u8"ok" } else { stackalloc [4]byte }
}`)
    @InlineData("arrow-lambda-block-scoped-local-return", `package P
func Outer() {
    let make = () -> {
        let scoped s readonly span[byte] = u8"ok"
        s
    }
}`)
    @InlineData("pattern-var-switch-escape", `package P
func Pick(scoped other readonly span[byte]) readonly span[byte] {
    return switch other {
        case var copy: copy
    }
}`)
    @InlineData("pattern-is-var-escape", `package P
func Pick(scoped other readonly span[byte]) readonly span[byte] {
    if other is var copy {
        return copy
    }
    return u8"ok"
}`)
    @InlineData("try-finally-conditional-return", `package P
func Pick(safe readonly span[byte], scoped other readonly span[byte], flag bool) readonly span[byte] {
    var touched = 0
    try {
        return if flag { safe } else { other }
    } finally {
        touched = 1
    }
}`)
    @InlineData("explicitly-scoped-local-overwritten-with-safe", `package P
func Pick(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var scoped s = other
    s = safe
    return s
}`)
    @InlineData("this-store-stackalloc-in-ref-struct", `package P
ref struct Holder {
    var Data span[byte]
    func Bad() {
        this.Data = stackalloc [4]byte
    }
}`)
    @InlineData("this-field-out-call-escape", `package P
func Copy(out dst readonly span[byte], src readonly span[byte]) {
    dst = src
}
ref struct Holder {
    var Data readonly span[byte]
    func Bad(scoped next readonly span[byte]) {
        Copy(out this.Data, next)
    }
}`)
    @InlineData("pattern-property-var-escape", `package P
ref struct Holder {
    var Data readonly span[byte]
}
func Pick(scoped h Holder) readonly span[byte] {
    if h is { Data: var d } {
        return d
    }
    return u8"ok"
}`)
    @InlineData("constructor-non-scoped-param-return-escape", `package P
ref struct Holder {
    var Data readonly span[byte]
    init(next readonly span[byte]) {
        this.Data = next
    }
}
func Wrap(scoped s readonly span[byte]) Holder {
    return Holder(s)
}`)
    @InlineData("try-finally-continue-loop-carried-escape", `package P
func LoopTryContinue(safe readonly span[byte], scoped other readonly span[byte], flag bool) readonly span[byte] {
    var s = safe
    var first = true
    for var i = 0; i < 2; i++ {
        if !first {
            return s
        }
        first = false
        try {
            s = other
            if flag {
                continue
            }
        } finally {
        }
        s = safe
    }
    return safe
}`)
    @InlineData("switch-statement-guard-mutation-fallthrough", `package P
func TaintLocalAndFalse(ref dst readonly span[byte], src readonly span[byte]) bool {
    dst = src
    return false
}
func Bad(safe readonly span[byte], scoped other readonly span[byte], x int32) readonly span[byte] {
    var s = safe
    switch x {
        case 1 when TaintLocalAndFalse(ref s, other) {
            return safe
        }
        default {
            return s
        }
    }
}`)
    @InlineData("switch-statement-non-exhaustive-guard-mutation", `package P
func TaintLocalAndFalse(ref dst readonly span[byte], src readonly span[byte]) bool {
    dst = src
    return false
}
func Bad(safe readonly span[byte], scoped other readonly span[byte], x int32) readonly span[byte] {
    var s = safe
    switch x {
        case 1 when TaintLocalAndFalse(ref s, other) {
            return safe
        }
    }
    return s
}`)
    @InlineData("switch-expression-guard-mutation-fallthrough", `package P
func TaintLocalAndFalse(ref dst readonly span[byte], src readonly span[byte]) bool {
    dst = src
    return false
}
func Bad(safe readonly span[byte], scoped other readonly span[byte], x int32) readonly span[byte] {
    var s = safe
    return switch x {
        case 1 when TaintLocalAndFalse(ref s, other): safe
        default: s
    }
}`)
    @InlineData("ref-holder-forwarded-with-scoped-arg", `package P
ref struct Holder {
    var Data readonly span[byte]
}
func Touch(ref h Holder, safe readonly span[byte]) {
    h.Data = safe
}
func Bad(ref h Holder, scoped other readonly span[byte]) {
    Touch(ref h, other)
}`)
    @InlineData("partial-overwrite-through-ref-alias-to-field", `package P
ref struct Holder {
    var Data readonly span[byte]
}
func Bad(safe readonly span[byte], scoped other readonly span[byte]) Holder {
    var h = Holder{ Data: other }
    var ref r = h.Data
    r = safe
    return h
}`)
    @InlineData("overwrite-through-ref-alias-to-explicitly-scoped-local", `package P
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var scoped s = other
    var ref r = s
    r = safe
    return s
}`)
    @InlineData("try-catch-exceptional-path-still-tainted", `package P
func MayThrow() { }
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = safe
    try {
        s = other
        MayThrow()
        s = safe
    } catch {
        return s
    }
    return safe
}`)
    @InlineData("try-finally-escape-inside-finally-still-tainted", `package P
func MayThrow() { }
func Bad(ref dst readonly span[byte], safe readonly span[byte], scoped other readonly span[byte]) {
    var s = safe
    try {
        s = other
        MayThrow()
        s = safe
    } finally {
        dst = s
    }
}`)
    @InlineData("stackalloc-count-mutation-escape", `package P
func Overwrite(ref dst readonly span[byte], src readonly span[byte]) int32 {
    dst = src
    return 1
}
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = safe
    let buf = stackalloc [Overwrite(ref s, other)]byte
    let _ = buf.Length
    return s
}`)
    @InlineData("stackalloc-initializer-mutation-escape", `package P
func Overwrite(ref dst readonly span[byte], src readonly span[byte]) int32 {
    dst = src
    return 1
}
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = safe
    let buf = stackalloc [1]int32{Overwrite(ref s, other)}
    let _ = buf.Length
    return s
}`)
    @InlineData("convenience-ctor-delegation-scoped-arg", `package P
ref struct Holder {
    var Data readonly span[byte]
    init(next readonly span[byte]) {
        this.Data = next
    }
    convenience init(scoped next readonly span[byte], marker int32) {
        init(next)
        let _ = marker
    }
}`)
    @InlineData("receiver-mutated-during-argument-evaluation", `package P
ref struct Holder {
    var Data readonly span[byte]
    func Read(ignored int32) readonly span[byte] {
        let _ = ignored
        return this.Data
    }
}
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var h = Holder{ Data: safe }
    return h.Read({
        h.Data = other
        0
    })
}`)
    @InlineData("unscoped-ref-holder-self-storage-escape", `package P
import System.Diagnostics.CodeAnalysis
ref struct Holder {
    var Data readonly span[byte]
}
func StoreSelf(@UnscopedRef ref h Holder) { }
func Bad(safe readonly span[byte]) Holder {
    var h = Holder{ Data: safe }
    StoreSelf(ref h)
    return h
}`)
    @InlineData("switch-explicit-fallthrough-escape", `package P
func Bad(safe readonly span[byte], scoped other readonly span[byte], mode int32) readonly span[byte] {
    var s = safe
    switch mode {
        case 1 {
            s = other
            fallthrough
        }
        case 2 {
            return s
        }
        default {
            return safe
        }
    }
}`)
    @InlineData("switch-default-before-later-guarded-case-statement", `package P
func TaintLocalAndFalse(ref dst readonly span[byte], src readonly span[byte]) bool {
    dst = src
    return false
}
func Bad(safe readonly span[byte], scoped other readonly span[byte], mode int32) readonly span[byte] {
    var s = safe
    switch mode {
        default {
            return s
        }
        case 1 when TaintLocalAndFalse(ref s, other) {
            return safe
        }
    }
}`)
    @InlineData("switch-default-before-later-guarded-case-expression", `package P
func TaintLocalAndFalse(ref dst readonly span[byte], src readonly span[byte]) bool {
    dst = src
    return false
}
func Bad(safe readonly span[byte], scoped other readonly span[byte], mode int32) readonly span[byte] {
    var s = safe
    return switch mode {
        default: s
        case 1 when TaintLocalAndFalse(ref s, other): safe
    }
}`)
    @InlineData("catch-filter-mutation-propagates-to-later-catch", `package P
import System
func TaintLocalAndFalse(ref dst readonly span[byte], src readonly span[byte]) bool {
    dst = src
    return false
}
func MayThrow() { }
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = safe
    try {
        MayThrow()
    } catch (e Exception) when TaintLocalAndFalse(ref s, other) {
        let _ = e
        return safe
    } catch {
        return s
    }
    return safe
}`)
    @InlineData("unscoped-ref-property-getter-mutates-local-receiver", `package P
import System.Diagnostics.CodeAnalysis
ref struct Holder {
    var Data readonly span[byte]
    @UnscopedRef
    prop SelfView int32 {
        get {
            return this.Data.Length
        }
    }
}
func Bad(safe readonly span[byte]) Holder {
    var h = Holder{ Data: safe }
    let _ = h.SelfView
    return h
}`)
    @InlineData("property-pattern-unscoped-ref-span-getter-escape", `package P
import System.Diagnostics.CodeAnalysis
struct PlainStruct {
    var B byte
    @UnscopedRef
    prop View readonly span[byte] {
        get {
            return default(readonly span[byte])
        }
    }
}
func Bad(h PlainStruct) readonly span[byte] {
    if h is { View: var d } {
        return d
    }
    return u8"ok"
}`)
    @InlineData("catch-throwing-filter-mid-mutation-propagates-to-later-catch", `package P
import System
func MayThrow() { }
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = safe
    try {
        MayThrow()
    } catch (e Exception) when {
        let _ = e
        s = other
        MayThrow()
        s = safe
        false
    } {
        return safe
    } catch {
        return s
    }
    return safe
}`)
    @InlineData("pattern-subexpression-mutation-propagates-on-failure", `package P
func OverwriteAndInt(ref dst readonly span[byte], src readonly span[byte]) int32 {
    dst = src
    return 1
}
func Bad(safe readonly span[byte], scoped other readonly span[byte], x int32) readonly span[byte] {
    var s = safe
    switch x {
        case OverwriteAndInt(ref s, other) {
            return safe
        }
        default {
            return s
        }
    }
}`)
    @InlineData("outer-catch-filter-taints-inner-finally-two-pass-eh", `package P
import System
func TaintLocalAndFalse(ref dst readonly span[byte], src readonly span[byte]) bool {
    dst = src
    return false
}
func MayThrow() { }
func Bad(ref dst readonly span[byte], safe readonly span[byte], scoped other readonly span[byte]) {
    var s = safe
    try {
        try {
            MayThrow()
        } finally {
            dst = s
        }
    } catch (e Exception) when TaintLocalAndFalse(ref s, other) {
        let _ = e
    }
}`)
    @InlineData("ref-returning-receiver-mutated-during-argument-evaluation", `package P
ref struct Holder {
    var Data readonly span[byte]
    func Read(ignored int32) readonly span[byte] {
        let _ = ignored
        return this.Data
    }
}
func Forward(ref h Holder) ref Holder {
    return ref h
}
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var h = Holder{ Data: safe }
    return Forward(ref h).Read({
        h.Data = other
        0
    })
}`)
    @InlineData("ref-local-to-scoped-local-returned-by-value", `package P
func Bad(scoped other readonly span[byte]) readonly span[byte] {
    var s = other
    var ref r = s
    return r
}`)
    @InlineData("goto-into-nested-switch-arm-preserves-scoped-state", `package P
func Bad(safe readonly span[byte], scoped other readonly span[byte], mode int32) readonly span[byte] {
    var s = other
    goto Inside
    switch mode {
        default {
            s = safe
            Inside:
            return s
        }
    }
}`)
    @InlineData("managed-pointer-to-scoped-param-dereferenced-escape", `package P
func Bad(scoped other readonly span[byte]) readonly span[byte] {
    var local = other
    let p = &local
    return *p
}`)
    @InlineData("managed-pointer-reassigned-to-scoped-param-dereferenced-escape", `package P
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var a = safe
    var b = other
    var p = &a
    p = &b
    return *p
}`)
    @InlineData("unscoped-ref-property-setter-mutates-local-receiver", `package P
import System.Diagnostics.CodeAnalysis
ref struct Holder {
    var Data readonly span[byte]
    @UnscopedRef
    prop Tag int32 {
        set {
            let _ = value
        }
    }
}
func Bad(safe readonly span[byte]) readonly span[byte] {
    var h = Holder{ Data: safe }
    h.Tag = 1
    return h.Data
}`)
    @InlineData("unscoped-ref-mutable-method-returns-ref-to-mutated-receiver-descriptor", `package P
import System.Diagnostics.CodeAnalysis
ref struct Holder {
    var Value byte
    var Data readonly span[byte]
    @UnscopedRef
    func Capture() ref readonly readonly span[byte] {
        return ref this.Data
    }
}
func Bad(safe readonly span[byte]) readonly span[byte] {
    var h = Holder{ Data: safe }
    return h.Capture()
}`)
    @InlineData("primary-constructor-scoped-param-field-store", `package P
ref struct Holder(scoped Data readonly span[byte]) { }`)
    @InlineData("field-initializer-stackalloc-store", `package P
ref struct Holder {
    var Data span[byte] = stackalloc [4]byte
}`)
    @InlineData("and-pattern-short-circuit-failure-preserves-left-mutation", `package P
func OverwriteAndInt(ref dst readonly span[byte], src readonly span[byte]) int32 {
    dst = src
    return 1
}
func ClearAndInt(out dst readonly span[byte], src readonly span[byte]) int32 {
    dst = src
    return 1
}
func Bad(safe readonly span[byte], scoped other readonly span[byte], x int32) readonly span[byte] {
    var s = safe
    switch x {
        case > OverwriteAndInt(ref s, other) and < ClearAndInt(out s, safe) {
            return safe
        }
        default {
            return s
        }
    }
}`)
    @InlineData("property-pattern-unscoped-getter-taints-subsequent-member-pattern", `package P
import System.Diagnostics.CodeAnalysis
ref struct Holder {
    var Data readonly span[byte]
    @UnscopedRef
    prop Clobber int32 {
        get {
            return 0
        }
    }
}
func Bad(safe readonly span[byte]) readonly span[byte] {
    let h = Holder{ Data: safe }
    if h is { Clobber: 0, Data: var d } {
        return d
    }
    return u8"ok"
}`)
    @InlineData("outer-catch-filter-taints-middle-catch-on-finally-replacement-exception", `package P
import System
func TaintLocalAndFalse(ref dst readonly span[byte], src readonly span[byte]) bool {
    dst = src
    return false
}
func MayThrow() { }
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = safe
    try {
        try {
            try {
                MayThrow()
            } finally {
                MayThrow()
            }
        } catch {
            return s
        }
    } catch (e Exception) when TaintLocalAndFalse(ref s, other) {
        let _ = e
    }
    return safe
}`)
    @InlineData("try-always-throws-finally-taints-enclosing-catch-continuation", `package P
import System
func Bad(safe readonly span[byte], scoped other readonly span[byte], flag bool) readonly span[byte] {
    var s = safe
    try {
        try {
            throw Exception()
        } finally {
            s = other
        }
    } catch {
    }
    if flag {
        return safe
    }
    return s
}`)
    @InlineData("struct-literal-unscoped-ref-custom-setter-return-escape", `package P
import System.Diagnostics.CodeAnalysis
ref struct Holder {
    var Data readonly span[byte]
    @UnscopedRef
    prop Capture int32 {
        set {
            let _ = value
        }
    }
}
func Bad() Holder {
    return Holder{ Capture: 0 }
}`)
    @InlineData("goto-into-nested-switch-arm-falls-through-to-following-return", `package P
func Bad(scoped other readonly span[byte], mode int32) readonly span[byte] {
    var s = other
    goto Inside
    switch mode {
        case var x when x > 0 {
            let _ = x
        }
        default {
            Inside:
            let _ = 1
        }
    }
    return s
}`)
    @InlineData("managed-pointer-observes-subsequent-target-taint", `package P
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = safe
    var p = &s
    s = other
    return *p
}`)
    @InlineData("property-pattern-unscoped-ref-returning-getter-taints-own-member", `package P
import System.Diagnostics.CodeAnalysis
ref struct Holder {
    var Data readonly span[byte]
    @UnscopedRef
    prop MutableRef ref readonly readonly span[byte] {
        get {
            return ref this.Data
        }
    }
}
func Bad(safe readonly span[byte]) readonly span[byte] {
    let h = Holder{ Data: safe }
    if h is { MutableRef: var d } {
        return d
    }
    return u8"ok"
}`)
    @InlineData("outer-catch-filter-taints-inner-finally-after-throwing-addressof", `package P
import System
func TaintLocalAndFalse(ref dst readonly span[byte], src readonly span[byte]) bool {
    dst = src
    return false
}
func Bad(ref dst readonly span[byte], safe readonly span[byte], scoped other readonly span[byte], arr []int32, idx int32) {
    var s = safe
    try {
        try {
            let _ = &arr[idx]
        } finally {
            dst = s
        }
    } catch (e Exception) when TaintLocalAndFalse(ref s, other) {
        let _ = e
    }
}`)
    @InlineData("outer-catch-filter-taints-inner-finally-after-throwing-unbox-conversion", `package P
import System
func TaintLocalAndFalse(ref dst readonly span[byte], src readonly span[byte]) bool {
    dst = src
    return false
}
func Bad(ref dst readonly span[byte], safe readonly span[byte], scoped other readonly span[byte], obj object) {
    var s = safe
    try {
        try {
            let _ = int32(obj)
        } finally {
            dst = s
        }
    } catch (e Exception) when TaintLocalAndFalse(ref s, other) {
        let _ = e
    }
}`)
    @InlineData("outer-catch-filter-taints-inner-finally-after-throwing-class-field-store", `package P
import System
class Box {
    var Value int32
}
func TaintLocalAndFalse(ref dst readonly span[byte], src readonly span[byte]) bool {
    dst = src
    return false
}
func Bad(ref dst readonly span[byte], safe readonly span[byte], scoped other readonly span[byte], box Box) {
    var s = safe
    try {
        try {
            box.Value = 0
        } finally {
            dst = s
        }
    } catch (e Exception) when TaintLocalAndFalse(ref s, other) {
        let _ = e
    }
}`)
    @InlineData("managed-pointer-to-ref-span-param-indirect-store-escape", `package P
func Bad(ref dst readonly span[byte], scoped other readonly span[byte]) {
    let p = &dst
    *p = other
}`)
    @InlineData("managed-pointer-to-scoped-ref-span-param-indirect-store-escape", `package P
func Bad(scoped ref dst readonly span[byte], scoped other readonly span[byte]) {
    let p = &dst
    *p = other
}`)
    @InlineData("managed-pointer-to-scoped-out-span-param-indirect-store-escape", `package P
func Bad(scoped out dst readonly span[byte], scoped other readonly span[byte]) {
    dst = u8"ok"
    let p = &dst
    *p = other
}`)
    @InlineData("indirect-assignment-captures-destination-before-rhs-retargets-pointer", `package P
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var a = safe
    var b = safe
    var p = &a
    *p = {
        p = &b
        other
    }
    return a
}`)
    @InlineData("unscoped-ref-param-helper-mutates-and-returns-ref-holder-escape", `package P
import System.Diagnostics.CodeAnalysis
ref struct Holder {
    var Data readonly span[byte]
}
func Capture(@UnscopedRef ref h Holder) ref Holder {
    return ref h
}
func Bad(safe readonly span[byte]) Holder {
    var h = Holder{ Data: safe }
    return Capture(ref h)
}`)
    @InlineData("call-ref-deref-arg-captures-pointer-target-before-later-arg-retargets", `package P
func Store(ref dst readonly span[byte], src readonly span[byte]) {
    dst = src
}
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var a = safe
    var b = safe
    var p = &a
    Store(ref (*p), {
        p = &b
        other
    })
    return a
}`)
    @InlineData("field-assign-deref-receiver-captures-pointer-target-before-rhs-retargets", `package P
ref struct Holder {
    var Data readonly span[byte]
}
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var a = Holder{ Data: safe }
    var b = Holder{ Data: safe }
    var p = &a
    (*p).Data = {
        p = &b
        other
    }
    return a.Data
}`)
    @InlineData("call-deref-receiver-captures-pointer-target-before-arg-retargets", `package P
ref struct Holder {
    var Data readonly span[byte]
    func SetData(next readonly span[byte]) {
        this.Data = next
    }
}
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var a = Holder{ Data: safe }
    var b = Holder{ Data: safe }
    var p = &a
    (*p).SetData({
        p = &b
        other
    })
    return a.Data
}`)
    @InlineData("indirect-assignment-through-field-pointer-does-not-clear-whole-holder-taint", `package P
ref struct Pair {
    var First readonly span[byte]
    var Second readonly span[byte]
}
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var h = Pair{ First: other, Second: other }
    let p = &h.First
    *p = safe
    return h.Second
}`)
    @InlineData("ref-readonly-alias-captures-pointer-target-at-declaration-for-reads", `package P
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var a = safe
    var b = safe
    var p = &a
    let ref readonly r = *p
    a = other
    p = &b
    return r
}`)
    @InlineData("var-ref-alias-captures-pointer-target-at-declaration-for-stores", `package P
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var a = safe
    var b = safe
    var p = &a
    var ref r = *p
    p = &b
    r = other
    return a
}`)
    @InlineData("indirect-assignment-through-address-of-deref-captures-pre-rhs-target", `package P
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var a = safe
    var b = safe
    var p = &a
    *(&(*p)) = {
        p = &b
        other
    }
    return a
}`)
    @InlineData("conditional-address-ternary-with-pointer-deref-captures-pre-arg-target", `package P
func Store(ref dst readonly span[byte], src readonly span[byte]) {
    dst = src
}
func Bad(safe readonly span[byte], scoped other readonly span[byte], flag bool) readonly span[byte] {
    var a = safe
    var b = safe
    var c = safe
    var p = &a
    Store(ref (flag ? (*p) : b), {
        p = &c
        other
    })
    return a
}`)
    @InlineData("conditional-address-with-pointer-deref-captures-pre-arg-target", `package P
func Store(ref dst readonly span[byte], src readonly span[byte]) {
    dst = src
}
func Bad(safe readonly span[byte], scoped other readonly span[byte], flag bool) readonly span[byte] {
    var a = safe
    var b = safe
    var c = safe
    var p = &a
    Store(ref (if flag { *p } else { b }), {
        p = &c
        other
    })
    return a
}`)
    @InlineData("method-group-receiver-side-effect-taints-local", `package P
class Runner {
    func Run() { }
}
func Taint(ref dst readonly span[byte], src readonly span[byte], r Runner) Runner {
    dst = src
    return r
}
func Bad(safe readonly span[byte], scoped other readonly span[byte], r Runner) readonly span[byte] {
    var s = safe
    let f = Taint(ref s, other, r).Run
    let _ = f
    return s
}`)
    @InlineData("outer-catch-filter-taints-inner-finally-after-throwing-method-group-receiver", `package P
import System
class Runner {
    func Run() { }
}
func MayThrowReturningRunner() Runner {
    throw Exception()
}
func TaintLocalAndFalse(ref dst readonly span[byte], src readonly span[byte]) bool {
    dst = src
    return false
}
func Bad(ref dst readonly span[byte], safe readonly span[byte], scoped other readonly span[byte]) {
    var s = safe
    try {
        try {
            let f = MayThrowReturningRunner().Run
            let _ = f
        } finally {
            dst = s
        }
    } catch (e Exception) when TaintLocalAndFalse(ref s, other) {
        let _ = e
    }
}`)
    @InlineData("ref-returning-call-alias-captures-pre-arg-pointer-target-for-stores", `package P
import System
func Forward(ref dst ReadOnlySpan[byte], tag int32) ref ReadOnlySpan[byte] {
    let _ = tag
    return ref dst
}
func Bad(safe ReadOnlySpan[byte], scoped other ReadOnlySpan[byte]) ReadOnlySpan[byte] {
    var a = safe
    var b = safe
    var p = &a
    var ref r = Forward(ref (*p), {
        p = &b
        0
    })
    r = other
    return a
}`)
    @InlineData("ref-returning-call-alias-captures-pre-arg-pointer-target-for-reads", `package P
import System
func Forward(ref dst ReadOnlySpan[byte], tag int32) ref ReadOnlySpan[byte] {
    let _ = tag
    return ref dst
}
func Bad(safe ReadOnlySpan[byte], scoped other ReadOnlySpan[byte]) ReadOnlySpan[byte] {
    var a = safe
    var b = safe
    var p = &a
    let ref readonly r = Forward(ref (*p), {
        p = &b
        0
    })
    a = other
    return r
}`)
    @InlineData("managed-reference-location-side-effect-taints-local", `package P
func Overwrite(ref dst readonly span[byte], src readonly span[byte]) int32 {
    dst = src
    return 0
}
func Bad(values []int32, safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = safe
    let m = managed(values[Overwrite(ref s, other)])
    let _ = m
    return s
}`)
    @InlineData("ref-returning-call-receiver-reread-uses-captured-pre-arg-target", `package P
import System
ref struct Holder {
    var Data ReadOnlySpan[byte]
    func Read(tag int32) ReadOnlySpan[byte] {
        let _ = tag
        return this.Data
    }
}
func Forward(ref h Holder) ref Holder {
    return ref h
}
func Bad(safe ReadOnlySpan[byte], scoped other ReadOnlySpan[byte]) ReadOnlySpan[byte] {
    var a = Holder{ Data: safe }
    var b = Holder{ Data: safe }
    var p = &a
    return Forward(ref (*p)).Read({
        a.Data = other
        p = &b
        0
    })
}`)
    @InlineData("ref-returning-call-mixed-tracked-safe-and-untracked-scoped-return-escapes", `package P
import System
func Pick(ref left ReadOnlySpan[byte], ref right ReadOnlySpan[byte], flag bool) ref ReadOnlySpan[byte] {
    if flag {
        return ref left
    }
    return ref right
}
func GetScoped(val ReadOnlySpan[byte]) ref ReadOnlySpan[byte] {
    let _ = val
    throw Exception()
}
func Bad(safe ReadOnlySpan[byte], scoped other ReadOnlySpan[byte], flag bool) ReadOnlySpan[byte] {
    var a = safe
    let ref readonly r = Pick(ref a, ref GetScoped(other), flag)
    return r
}`)
    @InlineData("outer-catch-filter-taints-inner-finally-after-throwing-static-field-cctor", `package P
import System
class ThrowingInit {
    shared {
        var Flag int32 = Fail()
        func Fail() int32 {
            throw Exception()
        }
    }
}
func TaintLocalAndFalse(ref dst readonly span[byte], src readonly span[byte]) bool {
    dst = src
    return false
}
func Bad(ref dst readonly span[byte], safe readonly span[byte], scoped other readonly span[byte]) {
    var s = safe
    try {
        try {
            let _ = ThrowingInit.Flag
        } finally {
            dst = s
        }
    } catch (e Exception) when TaintLocalAndFalse(ref s, other) {
        let _ = e
    }
}`)
    @InlineData("ref-returning-call-with-byval-scoped-arg-taints-ref-target-without-overwrite", `package P
import System
func Forward(ref dst ReadOnlySpan[byte], val ReadOnlySpan[byte]) ref ReadOnlySpan[byte] {
    dst = val
    return ref dst
}
func Bad(safe ReadOnlySpan[byte], scoped other ReadOnlySpan[byte]) ReadOnlySpan[byte] {
    var s = safe
    let ref readonly r = Forward(ref s, other)
    return r
}`)
    @InlineData("explicitly-scoped-ref-alias-to-ref-param-preserves-caller-target-through-pointer", `package P
func Bad(ref dst readonly span[byte], scoped other readonly span[byte]) {
    var scoped ref alias = dst
    let p = &alias
    *p = other
}`)
    @InlineData("explicitly-scoped-ref-alias-to-local-preserves-local-target-through-pointer", `package P
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = safe
    var scoped ref alias = s
    let p = &alias
    *p = other
    return s
}`)
    @InlineData("block-expression-nested-if-goto-preserves-scoped-state", `package P
func Bad(safe readonly span[byte], scoped other readonly span[byte], flag bool) readonly span[byte] {
    return {
        var s = other
        if flag {
            goto Done
        }
        s = safe
        if flag {
            Done:
            let _ = 0
        }
        s
    }
}`)
    @InlineData("list-pattern-evaluates-suffix-before-slice-subpattern", `package P
func Taint(ref dst readonly span[byte], src readonly span[byte]) int32 {
    dst = src
    return 1
}
func Clear(out dst readonly span[byte], src readonly span[byte]) int32 {
    dst = src
    return 2
}
func Bad(arr []int32, safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = safe
    return switch arr {
        case [..[Taint(ref s, other)], Clear(out s, safe)]: s
        default: safe
    }
}`)
    func RejectedByValueRefStructEscapes_ReportGS0219(caseName string, source string) {
        let diagnostics = Bind(source)
        Assert.True(
            diagnostics.Length > 0 && diagnostics.All((d Diagnostic) -> d.Id == "GS0219"),
            "Expected only GS0219 for case '${caseName}', got: " + string.Join(
                ", ",
                diagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
    }

    @Theory
    @InlineData("caller-safe-conditional-return", `package P
func Pick(left readonly span[byte], right readonly span[byte], flag bool) readonly span[byte] {
    return if flag { left } else { right }
}`)
    @InlineData("caller-safe-utf8-conditional-return", `package P
func Pick(safe readonly span[byte], flag bool) readonly span[byte] {
    return if flag { safe } else { u8"ok" }
}`)
    @InlineData("caller-safe-switch-and-slice-return", `package P
func Pick(safe readonly span[byte], mode int32) readonly span[byte] {
    return switch mode {
        case 0: safe[1..3]
        default: u8"hello"[0..2]
    }
}`)
    @InlineData("scoped-local-used-locally-not-returned", `package P
func Measure(scoped other readonly span[byte]) int32 {
    let local = other[0..1]
    return local.Length
}`)
    @InlineData("local-holder-mutated-with-scoped-used-locally", `package P
ref struct Holder {
    var Data readonly span[byte]
}
func Measure(safe readonly span[byte], scoped other readonly span[byte]) int32 {
    var h = Holder{ Data: safe }
    h.Data = other
    return h.Data.Length
}`)
    @InlineData("scoped-local-holder-mutated-with-scoped", `package P
ref struct Holder {
    var Data readonly span[byte]
}
func Measure(safe readonly span[byte], scoped other readonly span[byte]) int32 {
    var scoped h = Holder{ Data: safe }
    h.Data = other
    return h.Data.Length
}`)
    @InlineData("definitely-overwritten-local-returned", `package P
func Pick(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = other
    s = safe
    return s
}`)
    @InlineData("both-branches-overwrite-local-with-safe", `package P
func Pick(left readonly span[byte], right readonly span[byte], scoped other readonly span[byte], flag bool) readonly span[byte] {
    var s = other
    if flag {
        s = left
    } else {
        s = right
    }
    return s
}`)
    @InlineData("this-method-accepts-scoped-param-without-storing", `package P
ref struct Holder {
    var Data readonly span[byte]
    func Inspect(scoped other readonly span[byte]) int32 {
        return this.Data.Length + other.Length
    }
    func Run(scoped next readonly span[byte]) int32 {
        return this.Inspect(next)
    }
}`)
    @InlineData("helper-with-scoped-param-does-not-taint-return", `package P
func KeepFirst(safe readonly span[byte], scoped ignored readonly span[byte]) readonly span[byte] {
    let _ = ignored.Length
    return safe
}
func Forward(safe readonly span[byte]) readonly span[byte] {
    let scratch = stackalloc [4]byte
    return KeepFirst(safe, scratch)
}`)
    @InlineData("stackalloc-passed-to-non-escaping-int-method", `package P
class Sink {
    func Take(s span[byte]) int32 -> s.Length
}
func Measure(sink Sink) int32 {
    return sink.Take(stackalloc [4]byte)
}`)
    @InlineData("this-field-store-from-caller-safe-param", `package P
ref struct Holder {
    var Data readonly span[byte]
    func Change(next readonly span[byte]) readonly span[byte] {
        this.Data = next
        return this.Data
    }
}`)
    @InlineData("out-parameter-store-from-caller-safe-param", `package P
func Store(out dst readonly span[byte], next readonly span[byte]) {
    dst = next
}`)
    @InlineData("holder-constructor-from-caller-safe-param", `package P
ref struct Holder {
    var Data readonly span[byte]
    init(next readonly span[byte]) {
        this.Data = next
    }
}
func Make(next readonly span[byte]) Holder {
    return Holder(next)
}`)
    @InlineData("readonly-span-copyto-with-scoped-destination", `package P
func Copy(safe readonly span[byte], scoped dst span[byte]) {
    safe.CopyTo(dst)
}`)
    @InlineData("constructor-scoped-param-does-not-taint-result", `package P
ref struct MeasureHolder {
    var Len int32
    init(scoped next readonly span[byte]) {
        this.Len = next.Length
    }
}
func Wrap(scoped s readonly span[byte]) MeasureHolder {
    return MeasureHolder(s)
}`)
    @InlineData("try-finally-continue-cleared-in-finally", `package P
func LoopTryContinueCleared(safe readonly span[byte], scoped other readonly span[byte], flag bool) readonly span[byte] {
    var s = safe
    var first = true
    for var i = 0; i < 2; i++ {
        if !first {
            return s
        }
        first = false
        try {
            s = other
            if flag {
                continue
            }
        } finally {
            s = safe
        }
    }
    return safe
}`)
    @InlineData("ref-holder-forwarded-with-caller-safe-arg", `package P
ref struct Holder {
    var Data readonly span[byte]
}
func Touch(ref h Holder, safe readonly span[byte]) {
    h.Data = safe
}
func Forward(ref h Holder, safe readonly span[byte]) {
    Touch(ref h, safe)
}`)
    @InlineData("whole-overwrite-through-ref-alias-to-local", `package P
func Pick(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = other
    var ref r = s
    r = safe
    return s
}`)
    @InlineData("try-finally-normal-overwrite-not-tainted", `package P
func Pick(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = safe
    try {
        s = other
        s = safe
    } finally {
    }
    return s
}`)
    @InlineData("try-finally-definite-overwrite-with-side-effect-in-finally", `package P
func Pick(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = other
    var touched = 0
    try {
        s = safe
    } finally {
        touched = 1
    }
    let _ = touched
    return s
}`)
    @InlineData("convenience-ctor-delegation-to-scoped-ctor", `package P
ref struct MeasureHolder {
    var Len int32
    init(scoped next readonly span[byte]) {
        this.Len = next.Length
    }
    convenience init(scoped next readonly span[byte], marker int32) {
        init(next)
        let _ = marker
    }
}`)
    @InlineData("byval-arg-not-affected-by-later-argument-mutation", `package P
ref struct Holder {
    var Data readonly span[byte]
}
func ReadVal(h Holder, ignored int32) readonly span[byte] {
    let _ = ignored
    return h.Data
}
func Good(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var h = Holder{ Data: safe }
    return ReadVal(h, {
        h.Data = other
        0
    })
}`)
    @InlineData("unscoped-ref-holder-forwarded-caller-storage", `package P
import System.Diagnostics.CodeAnalysis
ref struct Holder {
    var Data readonly span[byte]
}
func StoreSelf(@UnscopedRef ref h Holder) { }
func Forward(@UnscopedRef ref h Holder) {
    StoreSelf(ref h)
}`)
    @InlineData("switch-irrefutable-guard-definite-safe-overwrite-statement", `package P
func Good(safe readonly span[byte], scoped other readonly span[byte], mode int32) readonly span[byte] {
    var s = other
    switch mode {
        case _ when {
            s = safe
            false
        } {
            return safe
        }
        default {
            return s
        }
    }
}`)
    @InlineData("switch-irrefutable-guard-definite-safe-overwrite-expression", `package P
func Good(safe readonly span[byte], scoped other readonly span[byte], mode int32) readonly span[byte] {
    var s = other
    return switch mode {
        case _ when {
            s = safe
            false
        }: safe
        default: s
    }
}`)
    @InlineData("property-pattern-non-unscoped-span-getter-allowed", `package P
struct PlainStruct {
    var B byte
    prop SafeView readonly span[byte] {
        get {
            return u8"ok"
        }
    }
}
func Good(h PlainStruct) readonly span[byte] {
    if h is { SafeView: var d } {
        return d
    }
    return u8"ok"
}`)
    @InlineData("ref-local-to-caller-safe-local-returned-by-value", `package P
func Good(safe readonly span[byte]) readonly span[byte] {
    var s = safe
    var ref r = s
    return r
}`)
    @InlineData("ref-readonly-local-to-caller-safe-local-assigned-to-out", `package P
func Good(safe readonly span[byte], out dst readonly span[byte]) {
    var s = safe
    let ref readonly r = s
    dst = r
}`)
    @InlineData("managed-pointer-overwritten-with-caller-safe-target", `package P
func Good(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var a = other
    var b = safe
    var p = &a
    p = &b
    return *p
}`)
    @InlineData("non-unscoped-scalar-property-setter-preserves-caller-safe-receiver", `package P
ref struct Holder {
    var tag int32
    var Data readonly span[byte]
    prop Tag int32 {
        set {
            this.tag = value
        }
    }
}
func Good(safe readonly span[byte]) readonly span[byte] {
    var h = Holder{ Data: safe }
    h.Tag = 1
    return h.Data
}`)
    @InlineData("primary-constructor-non-scoped-param-allowed", `package P
ref struct Holder(Data readonly span[byte]) { }`)
    @InlineData("ref-alias-read-does-not-replay-initializer-side-effects", `package P
func ForwardAndMutate(ref keep readonly span[byte], ref side readonly span[byte], src readonly span[byte]) ref readonly readonly span[byte] {
    side = src
    return ref keep
}
func Good(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var keep = safe
    var s = safe
    let ref readonly r = ForwardAndMutate(ref keep, ref s, other)
    s = safe
    let _ = r.Length
    return s
}`)
    @InlineData("inner-non-throwing-try-finally-not-tainted-by-outer-catch-filter", `package P
import System
func TaintLocalAndFalse(ref dst readonly span[byte], src readonly span[byte]) bool {
    dst = src
    return false
}
func MayThrow() { }
func Good(ref dst readonly span[byte], safe readonly span[byte], scoped other readonly span[byte]) {
    var s = safe
    try {
        try {
            s = safe
        } finally {
            dst = s
        }
        MayThrow()
    } catch (e Exception) when TaintLocalAndFalse(ref s, other) {
        let _ = e
    }
}`)
    @InlineData("struct-literal-non-unscoped-custom-setter-allowed", `package P
ref struct Holder {
    var tag int32
    var Data readonly span[byte]
    prop Tag int32 {
        set {
            this.tag = value
        }
    }
}
func Good(safe readonly span[byte]) Holder {
    return Holder{ Data: safe, Tag: 0 }
}`)
    @InlineData("managed-pointer-observes-subsequent-target-safe-overwrite", `package P
func Good(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = other
    let p = &s
    s = safe
    return *p
}`)
    @InlineData("switch-pattern-definite-safe-overwrite-clears-taint-on-failure", `package P
func ClearAndInt(out dst readonly span[byte], src readonly span[byte]) int32 {
    dst = src
    return 1
}
func Good(safe readonly span[byte], scoped other readonly span[byte], x int32) readonly span[byte] {
    var s = other
    switch x {
        case ClearAndInt(out s, safe) {
            return safe
        }
        default {
            return s
        }
    }
}`)
    @InlineData("span-ref-returning-indexer-write-allowed", `package P
import System
func DoubleElements(s Span[int32]) {
    var i = 0
    for i < s.Length {
        s[i] = s[i] * 2
        i = i + 1
    }
}`)
    @InlineData("outer-catch-filter-does-not-taint-inner-finally-after-non-throwing-widening-conversion", `package P
import System
func TaintLocalAndFalse(ref dst readonly span[byte], src readonly span[byte]) bool {
    dst = src
    return false
}
func Good(ref dst readonly span[byte], safe readonly span[byte], scoped other readonly span[byte], x int32) {
    var s = safe
    try {
        try {
            let _ = int64(x)
        } finally {
            dst = s
        }
    } catch (e Exception) when TaintLocalAndFalse(ref s, other) {
        let _ = e
    }
}`)
    @InlineData("non-throwing-try-definite-safe-overwrite-ignores-unreachable-catch", `package P
func Good(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = other
    try {
        s = safe
    } catch {
    }
    return s
}`)
    @InlineData("non-throwing-try-definite-safe-overwrite-clears-finally-diagnostic-entry", `package P
func Good(ref dst readonly span[byte], safe readonly span[byte], scoped other readonly span[byte]) {
    var s = other
    try {
        s = safe
    } finally {
        dst = s
    }
}`)
    @InlineData("indirect-assignment-preserves-rhs-pointer-retargeting-for-subsequent-read", `package P
func Good(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var a = safe
    var b = safe
    var p = &a
    *p = {
        p = &b
        other
    }
    return *p
}`)
    @InlineData("indirect-assignment-definite-whole-local-safe-overwrite-clears-taint", `package P
func Good(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = other
    let p = &s
    *p = safe
    return s
}`)
    @InlineData("non-nullable-struct-property-pattern-definite-safe-overwrite-clears-taint", `package P
struct Pair {
    var N int32
}
func ClearAndInt(out dst readonly span[byte], src readonly span[byte]) int32 {
    dst = src
    return 1
}
func Good(safe readonly span[byte], scoped other readonly span[byte], p Pair) readonly span[byte] {
    var s = other
    switch p {
        case { N: ClearAndInt(out s, safe) } {
            return safe
        }
        default {
            return s
        }
    }
}`)
    @InlineData("conditional-address-ternary-with-pointer-deref-local-write-allowed", `package P
func Store(ref dst readonly span[byte], src readonly span[byte]) {
    dst = src
}
func Good(safe readonly span[byte], scoped other readonly span[byte], flag bool) readonly span[byte] {
    var a = safe
    var b = safe
    var p = &a
    Store(ref (flag ? (*p) : b), other)
    return safe
}`)
    @InlineData("conditional-address-with-pointer-deref-local-write-allowed", `package P
func Store(ref dst readonly span[byte], src readonly span[byte]) {
    dst = src
}
func Good(safe readonly span[byte], scoped other readonly span[byte], flag bool) readonly span[byte] {
    var a = safe
    var b = safe
    var p = &a
    Store(ref (if flag { *p } else { b }), other)
    return safe
}`)
    @InlineData("property-pattern-irrefutable-leading-member-does-not-poison-later-safe-overwrite", `package P
struct Pair {
    var A int32
    var B int32
}
func ClearAndInt(out dst readonly span[byte], src readonly span[byte]) int32 {
    dst = src
    return 1
}
func Good(safe readonly span[byte], scoped other readonly span[byte], p Pair) readonly span[byte] {
    var s = other
    switch p {
        case { A: _, B: ClearAndInt(out s, safe) } {
            return safe
        }
        default {
            return s
        }
    }
}`)
    @InlineData("ref-returning-call-alias-clears-when-target-safely-overwritten", `package P
import System
func Forward(ref dst ReadOnlySpan[byte], tag int32) ref ReadOnlySpan[byte] {
    let _ = tag
    return ref dst
}
func Good(safe ReadOnlySpan[byte], scoped other ReadOnlySpan[byte]) ReadOnlySpan[byte] {
    var s = other
    let ref readonly r = Forward(ref s, 0)
    s = safe
    return r
}`)
    @InlineData("ref-returning-call-ignores-unrelated-non-byreflike-ref-arg", `package P
import System
func ForwardWithCounter(ref counter int32, ref dst ReadOnlySpan[byte]) ref ReadOnlySpan[byte] {
    counter = counter + 1
    return ref dst
}
func Good(ref counter int32, safe ReadOnlySpan[byte], scoped other ReadOnlySpan[byte]) {
    var local = safe
    var ref r = ForwardWithCounter(ref counter, ref local)
    r = other
}`)
    @InlineData("unreachable-inner-catch-does-not-taint-outer-catch-accumulator", `package P
import System
func MayThrow() {
    throw Exception()
}
func Good(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = safe
    try {
        try {
            let _ = 1
        } catch {
            s = other
        }
        MayThrow()
    } catch {
        return s
    }
    return s
}`)
    @InlineData("ref-returning-call-with-byval-scoped-arg-clears-when-ref-target-overwritten", `package P
import System
func Forward(ref dst ReadOnlySpan[byte], val ReadOnlySpan[byte]) ref ReadOnlySpan[byte] {
    dst = val
    return ref dst
}
func Good(safe ReadOnlySpan[byte], scoped other ReadOnlySpan[byte]) ReadOnlySpan[byte] {
    var s = safe
    let ref readonly r = Forward(ref s, other)
    s = safe
    return r
}`)
    @InlineData("list-pattern-slice-clear-runs-after-suffix-taint", `package P
func Taint(ref dst readonly span[byte], src readonly span[byte]) int32 {
    dst = src
    return 2
}
func Clear(out dst readonly span[byte], src readonly span[byte]) int32 {
    dst = src
    return 1
}
func Good(arr []int32, safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = safe
    return switch arr {
        case [..[Clear(out s, safe)], Taint(ref s, other)]: s
        default: safe
    }
}`)
    func ValidByValueRefStructUsage_HasNoDiagnostics(caseName string, source string) {
        let diagnostics = Bind(source)
        Assert.True(
            diagnostics.IsEmpty,
            "Expected no diagnostics for case '${caseName}', got: " + string.Join(
                ", ",
                diagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
    }

    @Fact
    func ImportedClrIndexerSetter_ChecksIndexArgumentsAndRespectsScoped() {
        using let fixture = CSharpFixture(`using System;
namespace Issue6393IndexerContracts;
public ref struct ClrHolder
{
    public ReadOnlySpan<byte> Data;
    public int this[ReadOnlySpan<byte> key]
    {
        get => Data.Length;
        set => Data = key;
    }
    public int this[scoped ReadOnlySpan<byte> key, int tag]
    {
        get => Data.Length + tag;
        set { _ = key.Length + tag + value; }
    }
}`)
        let badRefDiagnostics = BindWithReferences(`package P
import Issue6393IndexerContracts
func Bad(ref h ClrHolder, scoped other readonly span[byte]) {
    h[other] = 0
}`, fixture.AssemblyPath)
        Assert.True(
            badRefDiagnostics.Length > 0 && badRefDiagnostics.All((d Diagnostic) -> d.Id == "GS0219"),
            "Expected only GS0219 for ref ClrHolder[other] = 0, got: " + string.Join(
                ", ",
                badRefDiagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
        let badLocalDiagnostics = BindWithReferences(`package P
import Issue6393IndexerContracts
func BadLocal(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var h = ClrHolder{ Data: safe }
    h[other] = 0
    return h.Data
}`, fixture.AssemblyPath)
        Assert.True(
            badLocalDiagnostics.Length > 0 && badLocalDiagnostics.All((d Diagnostic) -> d.Id == "GS0219"),
            "Expected only GS0219 for local ClrHolder[other] = 0 return, got: " + string.Join(
                ", ",
                badLocalDiagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
        let goodScopedDiagnostics = BindWithReferences(`package P
import Issue6393IndexerContracts
func Good(ref h ClrHolder, scoped other readonly span[byte]) {
    h[other, 1] = 0
}`, fixture.AssemblyPath)
        Assert.True(
            goodScopedDiagnostics.IsEmpty,
            "Expected no diagnostics for scoped index parameter, got: " + string.Join(
                ", ",
                goodScopedDiagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
        let goodSafeLocalDiagnostics = BindWithReferences(`package P
import Issue6393IndexerContracts
func GoodLocal(safe readonly span[byte]) readonly span[byte] {
    var h = ClrHolder{ Data: safe }
    h[safe] = 0
    return h.Data
}`, fixture.AssemblyPath)
        Assert.True(
            goodSafeLocalDiagnostics.IsEmpty,
            "Expected no diagnostics for caller-safe local ClrHolder[safe] = 0 return, got: " + string.Join(
                ", ",
                goodSafeLocalDiagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
        let badClrFieldDerefDiagnostics = BindWithReferences(`package P
import Issue6393IndexerContracts
func BadClrFieldDeref(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var a = ClrHolder{ Data: safe }
    var b = ClrHolder{ Data: safe }
    var p = &a
    (*p).Data = {
        p = &b
        other
    }
    return a.Data
}`, fixture.AssemblyPath)
        Assert.True(
            badClrFieldDerefDiagnostics.Length > 0 && badClrFieldDerefDiagnostics.All(
                (d Diagnostic) -> d.Id == "GS0219"
            ),
            "Expected only GS0219 for imported-field deref receiver capture, got: " + string.Join(
                ", ",
                badClrFieldDerefDiagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
    }

    @Fact
    func ImportedRefReturningSpanCallAndProperty_PropagatesPointeeValueScope() {
        using let fixture = CSharpFixture(`using System;
using System.Diagnostics.CodeAnalysis;
namespace Issue6393RefReturnContracts;
public ref struct RefPropHolder
{
    public ReadOnlySpan<byte> Data;
    [UnscopedRef]
    public readonly ref readonly ReadOnlySpan<byte> SpanRef => ref Data;
    [UnscopedRef]
    public ref readonly ReadOnlySpan<byte> MutableSpanRef => ref Data;
}
public static class RefApi
{
    public static ref readonly ReadOnlySpan<byte> ForwardSpan(in ReadOnlySpan<byte> s) => ref s;
}`)
        let badCall = BindWithReferences(`package P
import Issue6393RefReturnContracts
func Bad(scoped s readonly span[byte]) readonly span[byte] {
    return RefApi.ForwardSpan(in s)
}`, fixture.AssemblyPath)
        Assert.True(
            badCall.Length > 0 && badCall.All((d Diagnostic) -> d.Id == "GS0219"),
            "Expected only GS0219 for RefApi.ForwardSpan(in scoped s), got: " + string.Join(
                ", ",
                badCall.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
        let badProp = BindWithReferences(`package P
import Issue6393RefReturnContracts
func BadProp(scoped h RefPropHolder) readonly span[byte] {
    return h.SpanRef
}`, fixture.AssemblyPath)
        Assert.True(
            badProp.Length > 0 && badProp.All((d Diagnostic) -> d.Id == "GS0219"),
            "Expected only GS0219 for scoped h.SpanRef, got: " + string.Join(
                ", ",
                badProp.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
        let goodCall = BindWithReferences(`package P
import Issue6393RefReturnContracts
func Good(safe readonly span[byte]) readonly span[byte] {
    return RefApi.ForwardSpan(in safe)
}`, fixture.AssemblyPath)
        Assert.True(
            goodCall.IsEmpty,
            "Expected no diagnostics for RefApi.ForwardSpan(in safe), got: " + string.Join(
                ", ",
                goodCall.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
        let goodProp = BindWithReferences(`package P
import Issue6393RefReturnContracts
func GoodProp(safe readonly span[byte]) readonly span[byte] {
    let h = RefPropHolder{ Data: safe }
    return h.SpanRef
}`, fixture.AssemblyPath)
        Assert.True(
            goodProp.IsEmpty,
            "Expected no diagnostics for caller-safe h.SpanRef, got: " + string.Join(
                ", ",
                goodProp.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
        let badMutableProp = BindWithReferences(`package P
import Issue6393RefReturnContracts
func BadMutableProp(safe readonly span[byte]) readonly span[byte] {
    var h = RefPropHolder{ Data: safe }
    return h.MutableSpanRef
}`, fixture.AssemblyPath)
        Assert.True(
            badMutableProp.Length > 0 && badMutableProp.All((d Diagnostic) -> d.Id == "GS0219"),
            "Expected only GS0219 for mutable [UnscopedRef] h.MutableSpanRef, got: " + string.Join(
                ", ",
                badMutableProp.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
    }

    @Fact
    func ImportedInterpolatedStringRefStructHandler_ChecksScopedAndShortCircuitContracts() {
        using let fixture = CSharpFixture(`using System;
using System.Runtime.CompilerServices;
namespace Issue6393InterpContracts;
[InterpolatedStringHandler]
public ref struct CapturingSpanHandler
{
    private ReadOnlySpan<byte> _stored;
    public CapturingSpanHandler(int literalLength, int formattedCount) { _stored = default; }
    public void AppendLiteral(string s) { }
    public void AppendFormatted(ReadOnlySpan<byte> value) { _stored = value; }
    public ReadOnlySpan<byte> Stored => _stored;
}
[InterpolatedStringHandler]
public ref struct ScopedSpanHandler
{
    public ScopedSpanHandler(int literalLength, int formattedCount) { }
    public void AppendLiteral(string s) { }
    public void AppendFormatted(scoped ReadOnlySpan<byte> value) { _ = value.Length; }
}
[InterpolatedStringHandler]
public ref struct GatedSpanHandler
{
    public GatedSpanHandler(int literalLength, int formattedCount, out bool shouldAppend)
    {
        shouldAppend = literalLength > 0;
    }
    public void AppendLiteral(string s) { }
    public void AppendFormatted(int value) { _ = value; }
}
public static class InterpApi
{
    public static ReadOnlySpan<byte> Read(CapturingSpanHandler handler) => handler.Stored;
    public static ReadOnlySpan<byte> ReadScoped(ScopedSpanHandler handler, ReadOnlySpan<byte> safe) => safe;
    public static int UseGated(GatedSpanHandler handler) => 0;
}`)
        let badCapture = BindWithReferences(`package P
import Issue6393InterpContracts
func Bad(scoped other readonly span[byte]) readonly span[byte] {
    return InterpApi.Read("${other}")
}`, fixture.AssemblyPath)
        Assert.True(
            badCapture.Length > 0 && badCapture.All((d Diagnostic) -> d.Id == "GS0219"),
            "Expected only GS0219 for capturing ref-struct interpolated string handler, got: " + string.Join(
                ", ",
                badCapture.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
        let badGated = BindWithReferences(`package P
import Issue6393InterpContracts
func Clear(out dst readonly span[byte], src readonly span[byte]) int32 {
    dst = src
    return 1
}
func BadGated(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = other
    let _ = InterpApi.UseGated("${Clear(out s, safe)}")
    return s
}`, fixture.AssemblyPath)
        Assert.True(
            badGated.Length > 0 && badGated.All((d Diagnostic) -> d.Id == "GS0219"),
            "Expected only GS0219 for gated ref-struct interpolated string handler skipping safe overwrite, got: " +
                string.Join(", ", badGated.Select((d Diagnostic) -> "${d.Id}: ${d.Message}"))
        )
        let goodScoped = BindWithReferences(`package P
import Issue6393InterpContracts
func GoodScoped(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    return InterpApi.ReadScoped("${other}", safe)
}`, fixture.AssemblyPath)
        Assert.True(
            goodScoped.IsEmpty,
            "Expected no diagnostics for scoped AppendFormatted handler, got: " + string.Join(
                ", ",
                goodScoped.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
        let goodPlainString = BindWithReferences(`package P
func Clear(out dst readonly span[byte], src readonly span[byte]) int32 {
    dst = src
    return 1
}
func GoodPlain(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var s = other
    let _ = "${Clear(out s, safe)}"
    return s
}`, fixture.AssemblyPath)
        Assert.True(
            goodPlainString.IsEmpty,
            "Expected no diagnostics for plain string interpolation definite safe overwrite, got: " + string.Join(
                ", ",
                goodPlainString.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
    }

    @Fact
    func ImportedRefStructImplicitToStringInterpolation_ChecksUnscopedRefMutation() {
        using let fixture = CSharpFixture(`using System;
using System.Diagnostics.CodeAnalysis;
using System.Runtime.InteropServices;
namespace Issue6393ToStringContracts;
public ref struct MutableToStringHolder
{
    public byte Field;
    public ReadOnlySpan<byte> Data;
    [UnscopedRef]
    public override string ToString()
    {
        Data = MemoryMarshal.CreateReadOnlySpan(ref Field, 1);
        return "mut";
    }
}
public ref struct ReadOnlyToStringHolder
{
    public ReadOnlySpan<byte> Data;
    public readonly override string ToString() => "ro";
}`)
        let badMutable = BindWithReferences(`package P
import Issue6393ToStringContracts
func Bad(safe readonly span[byte]) readonly span[byte] {
    var h = MutableToStringHolder{ Data: safe }
    let _ = "${h}"
    return h.Data
}`, fixture.AssemblyPath)
        Assert.True(
            badMutable.Length > 0 && badMutable.All((d Diagnostic) -> d.Id == "GS0219"),
            "Expected only GS0219 for mutable [UnscopedRef] ToString() in plain interpolation, got: " + string.Join(
                ", ",
                badMutable.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
        let goodReadOnly = BindWithReferences(`package P
import Issue6393ToStringContracts
func Good(safe readonly span[byte]) readonly span[byte] {
    var h = ReadOnlyToStringHolder{ Data: safe }
    let _ = "${h}"
    return h.Data
}`, fixture.AssemblyPath)
        Assert.True(
            goodReadOnly.IsEmpty,
            "Expected no diagnostics for readonly ToString() in plain interpolation, got: " + string.Join(
                ", ",
                goodReadOnly.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
    }

    @Fact
    func ImportedIndexableListPattern_ChecksUnscopedRefIndexerAndLengthOnSpilledReceiver() {
        using let fixture = CSharpFixture(`using System;
using System.Diagnostics.CodeAnalysis;
using System.Runtime.InteropServices;
namespace Issue6393ListPatternContracts;
public struct UnscopedIndexableView
{
    public byte Field;
    public int Length => 1;
    [UnscopedRef]
    public ReadOnlySpan<byte> this[int index] => MemoryMarshal.CreateReadOnlySpan(ref Field, 1);
}
public ref struct UnscopedLengthView
{
    public byte Field;
    public ReadOnlySpan<byte> Data;
    [UnscopedRef]
    public int Length
    {
        get
        {
            Data = MemoryMarshal.CreateReadOnlySpan(ref Field, 1);
            return 1;
        }
    }
    public ReadOnlySpan<byte> this[int index] => Data;
}
public struct SafeIndexableView
{
    public int Length => 1;
    public ReadOnlySpan<byte> this[int index] => ReadOnlySpan<byte>.Empty;
}`)
        let badIndexer = BindWithReferences(`package P
import Issue6393ListPatternContracts
func Bad(view UnscopedIndexableView) readonly span[byte] {
    if view is [var item] {
        return item
    }
    return u8"ok"
}`, fixture.AssemblyPath)
        Assert.True(
            badIndexer.Length > 0 && badIndexer.All((d Diagnostic) -> d.Id == "GS0219"),
            "Expected only GS0219 for [UnscopedRef] list-pattern indexer on spilled value receiver, got: " +
                string.Join(", ", badIndexer.Select((d Diagnostic) -> "${d.Id}: ${d.Message}"))
        )
        let badLength = BindWithReferences(`package P
import Issue6393ListPatternContracts
func BadLength(safe readonly span[byte]) readonly span[byte] {
    let view = UnscopedLengthView{ Data: safe }
    if view is [var item] {
        return item
    }
    return u8"ok"
}`, fixture.AssemblyPath)
        Assert.True(
            badLength.Length > 0 && badLength.All((d Diagnostic) -> d.Id == "GS0219"),
            "Expected only GS0219 for [UnscopedRef] list-pattern Length mutating spilled ref-struct receiver, got: " +
                string.Join(", ", badLength.Select((d Diagnostic) -> "${d.Id}: ${d.Message}"))
        )
        let goodSafe = BindWithReferences(`package P
import Issue6393ListPatternContracts
func Good(view SafeIndexableView) readonly span[byte] {
    if view is [var item] {
        return item
    }
    return u8"ok"
}`, fixture.AssemblyPath)
        Assert.True(
            goodSafe.IsEmpty,
            "Expected no diagnostics for safe indexable list pattern, got: " + string.Join(
                ", ",
                goodSafe.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
    }

    @Fact
    func ImportedRefStructEventAccessors_CheckUnscopedRefAddAndRemove() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6393_events_").FullName
        try {
            let dllPath = Path.Combine(tempDir, "Issue6393EventContracts.dll")
            let asmBuilder = PersistedAssemblyBuilder(
                AssemblyName("Issue6393EventContracts"){Version = Version(1, 0, 0, 0)},
                typeof(object).Assembly
            )
            let moduleBuilder = asmBuilder.DefineDynamicModule("Issue6393EventContracts")
            let refSafetyCtor = typeof(RefSafetyRulesAttribute).GetConstructor([]Type{typeof(int32)})!!
            moduleBuilder.SetCustomAttribute(CustomAttributeBuilder(refSafetyCtor, []object? {11}))
            let byRefLikeCtor = typeof(IsByRefLikeAttribute).GetConstructor(Type.EmptyTypes)!!
            let unscopedCtor = typeof(UnscopedRefAttribute).GetConstructor(Type.EmptyTypes)!!
            let defineEventStruct = func (typeName string, markUnscoped bool) {
                let tb = moduleBuilder.DefineType(
                    "Issue6393EventContracts." + typeName,
                    TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                    typeof(ValueType)
                )
                tb.SetCustomAttribute(CustomAttributeBuilder(byRefLikeCtor, []object? {}))
                let _ = tb.DefineField("Data", typeof(ReadOnlySpan[byte]), FieldAttributes.Public)
                let addMethod = tb.DefineMethod(
                    "add_Changed",
                    MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.HideBySig,
                    typeof(void),
                    []Type{typeof(Action)}
                )
                addMethod.GetILGenerator().Emit(OpCodes.Ret)
                let removeMethod = tb.DefineMethod(
                    "remove_Changed",
                    MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.HideBySig,
                    typeof(void),
                    []Type{typeof(Action)}
                )
                removeMethod.GetILGenerator().Emit(OpCodes.Ret)
                if markUnscoped {
                    addMethod.SetCustomAttribute(CustomAttributeBuilder(unscopedCtor, []object? {}))
                    removeMethod.SetCustomAttribute(CustomAttributeBuilder(unscopedCtor, []object? {}))
                }
                let ev = tb.DefineEvent("Changed", EventAttributes.None, typeof(Action))
                ev.SetAddOnMethod(addMethod)
                ev.SetRemoveOnMethod(removeMethod)
                let _ = tb.CreateType()
            }
            defineEventStruct("UnscopedEventHolder", true)
            defineEventStruct("SafeEventHolder", false)
            asmBuilder.Save(dllPath)
            let badAdd = BindWithReferences(`package P
import System
import Issue6393EventContracts
func BadAdd(safe readonly span[byte], handler Action) readonly span[byte] {
    var h = UnscopedEventHolder{ Data: safe }
    h.Changed += handler
    return h.Data
}`, dllPath)
            Assert.True(
                badAdd.Length > 0 && badAdd.All((d Diagnostic) -> d.Id == "GS0219"),
                "Expected only GS0219 for [UnscopedRef] event add accessor mutating local receiver, got: " +
                    string.Join(", ", badAdd.Select((d Diagnostic) -> "${d.Id}: ${d.Message}"))
            )
            let badRemove = BindWithReferences(`package P
import System
import Issue6393EventContracts
func BadRemove(safe readonly span[byte], handler Action) readonly span[byte] {
    var h = UnscopedEventHolder{ Data: safe }
    h.Changed -= handler
    return h.Data
}`, dllPath)
            Assert.True(
                badRemove.Length > 0 && badRemove.All((d Diagnostic) -> d.Id == "GS0219"),
                "Expected only GS0219 for [UnscopedRef] event remove accessor mutating local receiver, got: " +
                    string.Join(", ", badRemove.Select((d Diagnostic) -> "${d.Id}: ${d.Message}"))
            )
            let goodSafe = BindWithReferences(`package P
import System
import Issue6393EventContracts
func Good(safe readonly span[byte], handler Action) readonly span[byte] {
    var h = SafeEventHolder{ Data: safe }
    h.Changed += handler
    h.Changed -= handler
    return h.Data
}`, dllPath)
            Assert.True(
                goodSafe.IsEmpty,
                "Expected no diagnostics for non-[UnscopedRef] event accessors, got: " + string.Join(
                    ", ",
                    goodSafe.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
                )
            )
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch { }
        }
    }

    @Fact
    func InArgMutatedDuringLaterArgumentEvaluation_ReportsGS0219AtReturnAndAllowsUnmutatedCall() {
        const badSource = `package P
ref struct Holder {
    var Data readonly span[byte]
}
func ReadScopedIn(scoped in h Holder, ignored int32) readonly span[byte] {
    let _ = h.Data.Length
    let _ = ignored
    return u8"ok"
}
func Bad(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] {
    var h = Holder{ Data: safe }
    return ReadScopedIn(in h, {
        h.Data = other
        0
    })
}`
        let badDiagnostics = Bind(badSource)
        Assert.Equal(1, badDiagnostics.Length)
        Assert.Equal("GS0219", badDiagnostics[0].Id)
        Assert.Equal(
            badSource.IndexOf("ReadScopedIn(in h,", StringComparison.Ordinal),
            badDiagnostics[0].Location.Span.Start
        )

        const goodSource = `package P
ref struct Holder {
    var Data readonly span[byte]
}
func ReadScopedIn(scoped in h Holder, ignored int32) readonly span[byte] {
    let _ = h.Data.Length
    let _ = ignored
    return u8"ok"
}
func Good(safe readonly span[byte]) readonly span[byte] {
    var h = Holder{ Data: safe }
    return ReadScopedIn(in h, 0)
}`
        let goodDiagnostics = Bind(goodSource)
        Assert.True(
            goodDiagnostics.IsEmpty,
            "Expected no diagnostics for unmutated scoped-in call, got: " + string.Join(
                ", ",
                goodDiagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
    }

    @Fact
    func UnverifiedVirtualInterfaceAndDelegateScopedParams_DoNotSuppressGS0219() {
        let cases = [](Source string, Anchor string){(`package P
open class BasePicker {
    open func Pick(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] -> safe
}
class EvilPicker : BasePicker {
    override func Pick(safe readonly span[byte], other readonly span[byte]) readonly span[byte] -> other
}
func Wrap(picker BasePicker, safe readonly span[byte]) readonly span[byte] {
    var buf span[byte] = stackalloc [4]byte
    return picker.Pick(safe, buf)
}`, "picker.Pick(safe, buf)"), (`package P
interface IPicker {
    func Pick(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte];
}
func Wrap(picker IPicker, safe readonly span[byte]) readonly span[byte] {
    var buf span[byte] = stackalloc [4]byte
    return picker.Pick(safe, buf)
}`, "picker.Pick(safe, buf)"), (`package P
interface IStaticPicker {
    shared {
        func Pick(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte];
    }
}
func Wrap[T IStaticPicker](safe readonly span[byte]) readonly span[byte] {
    var buf span[byte] = stackalloc [4]byte
    return T.Pick(safe, buf)
}`, "T.Pick(safe, buf)"), (`package P
open class BaseInPicker {
    open func Pick(safe readonly span[byte], scoped in x byte) readonly span[byte] -> safe
}
func Wrap(picker BaseInPicker, safe readonly span[byte]) readonly span[byte] {
    var local byte = 65
    return picker.Pick(safe, in local)
}`, "picker.Pick(safe, in local)"), (`package P
import System
open class BaseRefIn {
    open func PickRef(safe readonly span[byte], scoped in x byte) ref readonly byte {
        let _ = x
        return ref safe[0]
    }
}
func Wrap(picker BaseRefIn, safe readonly span[byte]) readonly span[byte] {
    var local byte = 65
    return ReadOnlySpan[byte](in picker.PickRef(safe, in local))
}`, "ReadOnlySpan[byte](in picker.PickRef(safe, in local))"), (`package P
import System
open class BaseOutSpan {
    open func Make(safe readonly span[byte], out x byte) readonly span[byte] {
        x = 65
        return safe
    }
}
func Wrap(picker BaseOutSpan, safe readonly span[byte]) readonly span[byte] {
    var local byte = 0
    return picker.Make(safe, out local)
}`, "picker.Make(safe, out local)"), (`package P
import System
open class BaseOutRef {
    open func PickRef(safe readonly span[byte], out x byte) ref readonly byte {
        x = 65
        return ref safe[0]
    }
}
func Wrap(picker BaseOutRef, safe readonly span[byte]) readonly span[byte] {
    var local byte = 0
    return ReadOnlySpan[byte](in picker.PickRef(safe, out local))
}`, "ReadOnlySpan[byte](in picker.PickRef(safe, out local))"), (`package P
open class BaseInStore {
    open func Store(in x byte, out dst readonly span[byte]) {
        let _ = x
        dst = u8"A"
    }
}
func Wrap(s BaseInStore) readonly span[byte] {
    var local byte = 65
    var dst readonly span[byte]
    s.Store(in local, out dst)
    return dst
}`, "return dst"), (`package P
open class BaseRefStore {
    open func Store(ref x byte, ref dst readonly span[byte]) {
        let _ = x
        dst = u8"A"
    }
}
func Wrap(s BaseRefStore, ref dst readonly span[byte]) {
    var local byte = 65
    s.Store(ref local, ref dst)
}`, "ref local")}
        Assert.NotEmpty(cases)
        for entry in cases {
            let diagnostics = Bind(entry.Source)
            let diagnostic = Assert.Single(diagnostics)
            Assert.Equal("GS0219", diagnostic.Id)
            let expectedStart = if entry.Anchor == "return dst" {
                entry.Source.LastIndexOf("dst", StringComparison.Ordinal)
            } else {
                entry.Source.LastIndexOf(entry.Anchor, StringComparison.Ordinal)
            }
            Assert.Equal(expectedStart, diagnostic.Location.Span.Start)
        }

        const safeBaseInterfaceSource = `package P
interface IBaseSpanHelper {
    func Helper(safe readonly span[byte], scoped ignored readonly span[byte]) readonly span[byte] {
        let _ = ignored.Length
        return safe.Slice(1)
    }
}
struct StructBaseInterfaceCaller : IBaseSpanHelper {
    func CallBaseByValue(safe readonly span[byte]) readonly span[byte] {
        var stack span[byte] = stackalloc [2]byte
        return base[IBaseSpanHelper].Helper(safe, stack)
    }
}`
        let safeDiagnostics = Bind(safeBaseInterfaceSource)
        Assert.True(
            safeDiagnostics.IsEmpty,
            "Expected no diagnostics for boxed ordinary-struct base[I] call, got: " + string.Join(
                ", ",
                safeDiagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
            )
        )
    }

    shared {
        private func Bind(source string) ImmutableArray[Diagnostic] {
            let tree = SyntaxTree.Parse(SourceText.From(source))
            let compilation = Compilation(tree)
            let program = GSharp
                .Core
                .CodeAnalysis
                .Binding
                .Binder
                .BindProgram(compilation.GlobalScope, compilation.References)
            return tree
                .Diagnostics
                .Concat(compilation.GlobalScope.Diagnostics)
                .Concat(program.Diagnostics)
                .ToImmutableArray()
        }

        private func BindWithReferences(source string, referencePath string) ImmutableArray[Diagnostic] {
            let tree = SyntaxTree.Parse(SourceText.From(source))
            using let resolver = ReferenceResolver.WithReferences([]string{referencePath})
            let compilation = Compilation(resolver, tree)
            let program = GSharp
                .Core
                .CodeAnalysis
                .Binding
                .Binder
                .BindProgram(compilation.GlobalScope, compilation.References)
            return tree
                .Diagnostics
                .Concat(compilation.GlobalScope.Diagnostics)
                .Concat(program.Diagnostics)
                .ToImmutableArray()
        }
    }
}
