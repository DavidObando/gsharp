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
import System.Linq
import Xunit

/// Issue #6393: native by-value ref struct return and field/parameter store escape checks.
open class Issue6393ByValueRefStructEscapeTests {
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
    }

    shared {
        private func Bind(source string) ImmutableArray[Diagnostic] {
            let tree = SyntaxTree.Parse(SourceText.From(source))
            let compilation = Compilation(tree)
            let program = Binder.BindProgram(compilation.GlobalScope, compilation.References)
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
            let program = Binder.BindProgram(compilation.GlobalScope, compilation.References)
            return tree
                .Diagnostics
                .Concat(compilation.GlobalScope.Diagnostics)
                .Concat(program.Diagnostics)
                .ToImmutableArray()
        }
    }
}
