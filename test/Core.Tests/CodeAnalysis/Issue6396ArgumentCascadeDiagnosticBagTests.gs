package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Text
import System.Linq
import Xunit

/// Issue #6396: a GS0159 "cannot find function" whose call span strictly
/// contains an explicitly typed lambda parameter mismatch, and lies within the
/// call that owns the literal, is hidden when the bag is read. The entry stays
/// in the bag, so the binder's count, truncation and error checks do not
/// change. Other errors inside the call, and GS0159 for an enclosing call, are
/// kept.
class Issue6396ArgumentCascadeDiagnosticBagTests {
    private const SourceLine = "xs.Find((s int32) -> true)"

    @Fact
    func UnableToFindFunction_WithALambdaParameterMismatchInside_IsHiddenButKeptInTheBag() {
        let source = SourceText.From(SourceLine)
        let call = TextLocation(source, TextSpan(3, SourceLine.Length - 3))
        let bag = DiagnosticBag()
        ReportMismatch(bag, source, call)
        let mark = bag.Count
        bag.ReportUnableToFindFunction(call, "Find")
        Assert.Equal(2, bag.Count)
        Assert.True(bag.HasErrorSince(mark))
        let visible = Assert.Single(bag.ToImmutableArray())
        Assert.Equal("GS0155", visible.Id)
        let copy = DiagnosticBag()
        copy.AddRange(bag.ToImmutableArray())
        Assert.Equal(1, copy.Count)
    }

    @Fact
    func UnableToFindFunction_ReportedBeforeAHeldMismatch_IsHidden() {
        let source = SourceText.From(SourceLine)
        let call = TextLocation(source, TextSpan(3, SourceLine.Length - 3))
        let held = DiagnosticBag()
        ReportMismatch(held, source, call)
        let bag = DiagnosticBag()
        bag.ReportUnableToFindFunction(call, "Find")
        bag.AddRange(held.ToImmutableArray())
        Assert.Equal("GS0155", Assert.Single(bag.ToImmutableArray()).Id)
        bag.TruncateTo(1)
        Assert.Equal("GS0159", Assert.Single(bag.ToImmutableArray()).Id)
    }

    @Fact
    func UnableToFindFunction_WithAnUnmarkedErrorInside_IsKept() {
        let source = SourceText.From(SourceLine)
        let call = TextLocation(source, TextSpan(3, SourceLine.Length - 3))
        let inner = TextLocation(source, TextSpan(SourceLine.IndexOf("int32"), 5))
        let bag = DiagnosticBag()
        bag.ReportCannotConvert(inner, TypeSymbol.String, TypeSymbol.Int32)
        bag.ReportUnableToFindFunction(call, "Find")
        let ids = bag.ToImmutableArray().Select((d Diagnostic) -> d.Id).ToArray()
        Assert.Equal([]string{"GS0155", "GS0159"}, ids)
    }

    @Fact
    func UnableToFindFunction_WithAMismatchOutsideTheCall_IsKept() {
        let text = SourceLine + "\n" + SourceLine
        let source = SourceText.From(text)
        let call = TextLocation(source, TextSpan(SourceLine.Length + 4, SourceLine.Length - 3))
        let bag = DiagnosticBag()
        ReportMismatch(bag, source, TextLocation(source, TextSpan(3, SourceLine.Length - 3)))
        let other = SourceText.From(text)
        ReportMismatch(
            bag,
            other,
            TextLocation(other, TextSpan(SourceLine.Length + 4, SourceLine.Length - 3)),
            SourceLine.Length + 1
        )
        bag.ReportUnableToFindFunction(call, "Find")
        let ids = bag.ToImmutableArray().Select((d Diagnostic) -> d.Id).ToArray()
        Assert.Equal([]string{"GS0155", "GS0155", "GS0159"}, ids)
    }

    @Fact
    func UnableToFindFunction_ForAnEnclosingCall_IsKept() {
        let text = "Fnd(" + SourceLine + ")"
        let source = SourceText.From(text)
        let inner = TextLocation(source, TextSpan(7, SourceLine.Length - 3))
        let outer = TextLocation(source, TextSpan(0, text.Length))
        let bag = DiagnosticBag()
        ReportMismatch(bag, source, inner, 4)
        bag.ReportUnableToFindFunction(inner, "Find")
        bag.ReportUnableToFindFunction(outer, "Fnd")
        let visible = bag.ToImmutableArray()
        Assert.Equal([]string{"GS0155", "GS0159"}, visible.Select((d Diagnostic) -> d.Id).ToArray())
        Assert.Equal(outer.Span, visible[1].Location.Span)
    }

    @Fact
    func UnableToFindFunction_WithAMismatchOutsideAnyCall_IsKept() {
        let source = SourceText.From(SourceLine)
        let call = TextLocation(source, TextSpan(3, SourceLine.Length - 3))
        let bag = DiagnosticBag()
        let mark = bag.Count
        bag.ReportCannotConvert(
            TextLocation(source, TextSpan(SourceLine.IndexOf("int32"), 5)),
            TypeSymbol.String,
            TypeSymbol.Int32
        )
        bag.MarkLambdaParameterMismatchSince(mark, nil)
        bag.ReportUnableToFindFunction(call, "Find")
        let ids = bag.ToImmutableArray().Select((d Diagnostic) -> d.Id).ToArray()
        Assert.Equal([]string{"GS0155", "GS0159"}, ids)
    }

    private func ReportMismatch(bag DiagnosticBag, source SourceText, call TextLocation, offset int32 = 0) {
        let mark = bag.Count
        bag.ReportCannotConvert(
            TextLocation(source, TextSpan(offset + SourceLine.IndexOf("int32"), 5)),
            TypeSymbol.String,
            TypeSymbol.Int32
        )
        bag.MarkLambdaParameterMismatchSince(mark, call)
    }
}
