// <copyright file="GSharpFormatter.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Formatting

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System.Globalization
import System.Text

/// Produces the single canonical G# source form defined by ADR-0179.
shared class GSharpFormatter {
    private enum DiffKind {
        Equal,
        Delete,
        Insert
    }

    private data struct DiffOperation(Kind DiffKind, Text string) : IEquatable[DiffOperation] { }

    private data struct IncrementDecrementParts(
        Target ExpressionSyntax,
        OperatorToken SyntaxToken,
        Value ExpressionSyntax,
        ReturnsPreviousValue bool
    ) : IEquatable[IncrementDecrementParts] { }

    private class LayoutBuilder {
        private let tree SyntaxTree
        private let tokens List[LayoutToken]
        private let matchingDelimiters Dictionary[int32, int32] = Dictionary[int32, int32]()
        private let breaksBefore Dictionary[int32, int32] = Dictionary[int32, int32]()
        private let fusionCache Dictionary[string, bool] = Dictionary[string, bool](StringComparer.Ordinal)
        private let memberChains Dictionary[int32, MemberChainInfo] = Dictionary[int32, MemberChainInfo]()
        // The positions of the last dots of the chains that continue from a call.
        private let lastLinkDots HashSet[int32] = HashSet[int32]()
        // The starts of the links and the comments of the chains that hold a line comment between their links, by
        // position, with the position of the first of them. Each such link begins a line.
        private let commentedChains Dictionary[int32, int32] = Dictionary[int32, int32]()
        // The positions of the first comments behind code whose width does not count for a one-line if-expression
        // before them; after a comma or an operand separator, wherever the source has its newlines.
        private let uncountedComments HashSet[int32] = HashSet[int32]()
        // The start positions of the constructs that blocks and condition continuations indent from.
        private let anchorStarts HashSet[int32] = HashSet[int32]()
        private let anchorOwners HashSet[SyntaxNode] = HashSet[SyntaxNode](ReferenceEqualityComparer.Instance)
        private let separatorAnchorCache Dictionary[SyntaxNode, int32] = Dictionary[SyntaxNode, int32](
            ReferenceEqualityComparer.Instance
        )
        // The one-line text of each if-expression, by the position of its `if`, while probing (#6584).
        private let flatIfCandidates Dictionary[int32, string] = Dictionary[int32, string]()
        // The if-expressions laid out on one line, by the position of their `if`, and their block braces.
        private let flatIfs Dictionary[int32, string] = Dictionary[int32, string]()
        private let flattenedBraces HashSet[int32] = HashSet[int32]()
        // The if-expressions tried on one line, whether or not they fit, while the first pass probes them.
        private let triedIfs HashSet[int32] = HashSet[int32]()
        private var probing bool = false
        private var trialDepth int32 = 0
        private var ifExpressionTrials int32 = 0
        // The position of each tried if-expression that fits on one line, by the index of its last token.
        private let ifEnds Dictionary[int32, int32] = Dictionary[int32, int32]()

        init(tree SyntaxTree) {
            this.tree = tree
            tokens = BindTrivia(tree)
            BuildDelimiterMap()
            BuildMemberChains()
            BuildLineBoundaries()
            BuildAnchors()
        }

        // A construct's block and its broken condition indent from the line on which the construct
        // starts, so an `if` that is a broken operand nests its blocks under the `if`. O(n) in tokens.
        private func BuildAnchors() {
            for token in tokens {
                if OpensStructuralBrace(token) && AnchorOwner(token.Parent) is {} owner {
                    anchorOwners.Add(owner)
                    anchorStarts.Add(owner.Span.Start)
                }
            }
        }

        // The start of the construct that owns a structural brace or an operand separator: an
        // `else` block and an `else if` belong to the first `if` of their chain. A standalone block,
        // a statement of an enclosing block, is its own construct. -1 when none.
        private func AnchorOf(node SyntaxNode?) int32 -> AnchorOwner(node)?.Span.Start ?? -1

        private func AnchorOwner(node SyntaxNode?) SyntaxNode? {
            var owner = if IsBlock(node) && !IsBlock(node?.Parent) { node?.Parent } else { node }
            while owner != nil {
                if (owner is ElseClauseSyntax) {
                    owner = owner.Parent
                } else if (owner.Parent is ElseClauseSyntax) {
                    owner = owner.Parent
                } else if owner.Parent is ExpressionStatementSyntax && (owner.Parent?.Parent is ElseClauseSyntax) {
                    owner = owner.Parent
                } else {
                    break
                }
            }
            return owner
        }

        private func IsBlock(node SyntaxNode?) bool -> (node is BlockStatementSyntax or BlockExpressionSyntax)

        // The construct whose header contains an operand separator: the `when` of a guard, or the nearest enclosing
        // owner of a block (`if`, `if let`, `switch`, a function literal, …), so every construct whose blocks anchor
        // at its line also anchors its broken condition there. -1 when none. Each node is resolved once
        // (`separatorAnchorCache`), so the separators of a long left-associated expression take O(n) in total, not
        // O(n²).
        private func SeparatorAnchor(token LayoutToken) int32 {
            let visited = List[SyntaxNode]()
            var node = token.Parent
            var anchor = -1
            while node != nil {
                if separatorAnchorCache.TryGetValue(node, out var cached) {
                    anchor = cached
                    break
                }
                if GuardKeyword(node) is {} keyword {
                    anchor = keyword.Position
                    break
                }
                if anchorOwners.Contains(node) {
                    anchor = node.Span.Start
                    break
                }
                visited.Add(node)
                node = node.Parent
            }
            for unresolved in visited {
                separatorAnchorCache[unresolved] = anchor
            }
            return anchor
        }

        // Lays the tree out in passes. The first is the broken layout, and records the column of each
        // if-expression; the next keep on one line each if-expression whose one-line text fits from that
        // column, and break again each one whose whole rendered line then exceeds width, until none does.
        // The first pass ignores how the source laid out its if-expressions, so the result is idempotent.
        func Layout(width int32) string {
            let columns = Dictionary[int32, int32]()
            let ends = Dictionary[int32, int32]()
            probing = true
            let broken = Doc.Render(Build(), width, columns, ends)
            let codeEnds = CodeEnds(broken, ends)
            probing = false
            for candidate in flatIfCandidates {
                // The text that follows the if-expression on its last line, such as `.Length` or `)`, stays
                // after its one-line text.
                if columns.TryGetValue(candidate.Key, out var column) &&
                    ends.TryGetValue(EndProbe(candidate.Key), out var endOffset) &&
                    column + candidate.Value.Length + LineEnd(broken, endOffset, codeEnds) - endOffset <= width {
                    flatIfs[candidate.Key] = candidate.Value
                }
            }
            while flatIfs.Count > 0 {
                flattenedBraces.Clear()
                for var index = 0; index < tokens.Count; index++ {
                    if flatIfs.ContainsKey(tokens[index].Token.Position) &&
                        IfExpressionEnd(index, tokens.Count) is {} last {
                        for var inner = index; inner <= last; inner++ {
                            if tokens[inner].Token.Kind == SyntaxKind.OpenBraceToken {
                                flattenedBraces.Add(tokens[inner].Token.Position)
                            }
                        }
                    }
                }
                let offsets = Dictionary[int32, int32]()
                let laidOut = Doc.Render(Build(), width, nil, offsets)
                let laidOutCodeEnds = CodeEnds(laidOut, offsets)
                let overflowing = List[int32]()
                for probe in offsets {
                    if flatIfs.ContainsKey(probe.Key) && LineLength(laidOut, probe.Value, laidOutCodeEnds) > width {
                        overflowing.Add(probe.Key)
                    }
                }
                if overflowing.Count == 0 {
                    return laidOut
                }
                for position in overflowing {
                    flatIfs.Remove(position)
                }
            }
            return broken
        }

        // The number of if-expressions tried on one line, for the tests.
        prop IfExpressionTrials int32 {
            get -> ifExpressionTrials
        }

        private func LineLength(text string, offset int32, codeEnds Dictionary[int32, int32]) int32 {
            let start = if offset == 0 { 0 } else { text.LastIndexOf('\n', offset - 1) + 1 }
            return LineEnd(text, offset, codeEnds) - start
        }

        // LineEnd returns the end of the line at offset, without a comment whose width does not count.
        private func LineEnd(text string, offset int32, codeEnds Dictionary[int32, int32]) int32 {
            let end = NewlineAfter(text, offset)
            return codeEnds.GetValueOrDefault(end, end)
        }

        // CodeEnds returns the end of the code of each line of text that ends with an uncounted comment, by the
        // offset of the line's newline. offsets holds the rendered probes. O(n) time in text, O(c) space for c
        // comments.
        private func CodeEnds(text string, offsets Dictionary[int32, int32]) Dictionary[int32, int32] {
            let ends = Dictionary[int32, int32](uncountedComments.Count)
            for position in uncountedComments {
                if offsets.TryGetValue(position, out var offset) {
                    ends[NewlineAfter(text, offset)] = offset
                }
            }
            return ends
        }

        private func NewlineAfter(text string, offset int32) int32 {
            let newline = text.IndexOfAny([]char{'\r', '\n'}, offset)
            return if newline < 0 { text.Length } else { newline }
        }

        // The key of the probe after the last token of the if-expression at position.
        private func EndProbe(position int32) int32 -> -position - 1

        func Build() Doc -> if tokens.Count == 0 {
            Doc.HardLine
        } else {
            BuildRange(0, tokens.Count, suppressLeadingBreak: true, groupSegments: true)
        }

        private func BuildDelimiterMap() {
            let stack = Stack[int32]()
            for var i = 0; i < tokens.Count; i++ {
                let kind = tokens[i].Token.Kind
                if kind == SyntaxKind.OpenParenthesisToken ||
                    kind == SyntaxKind.OpenSquareBracketToken ||
                    kind == SyntaxKind.QuestionOpenBracketToken ||
                    kind == SyntaxKind.OpenBraceToken {
                    stack.Push(i)
                    continue
                }
                if !(
                    (
                        kind == SyntaxKind.CloseParenthesisToken ||
                            kind == SyntaxKind.CloseSquareBracketToken ||
                            kind == SyntaxKind.CloseBraceToken
                    )
                ) {
                    continue
                }
                if stack.Count == 0 {
                    continue
                }
                let open_ = stack.Pop()
                if IsMatching(tokens[open_].Token.Kind, kind) {
                    matchingDelimiters[open_] = i
                }
            }
        }

        private func BuildLineBoundaries() {
            let indexes = Dictionary[int32, int32](tokens.Count)
            for var i = 0; i < tokens.Count; i++ {
                indexes.TryAdd(tokens[i].Token.Position, i)
            }
            for parent in tree.Root.DescendantNodesAndSelf() {
                if !IsLineContainer(parent) {
                    continue
                }
                let children = parent
                    .GetChildren()
                    .Where(IsLineItem)
                    .OrderBy((child SyntaxNode) -> child.Span.Start)
                    .ToArray()
                for var i = 1; i < children.Length; i++ {
                    if children[i - 1].Span.End > children[i].Span.Start {
                        continue
                    }
                    let breakCount = if IsMemberBlankLine(children[i - 1], children[i]) { 2 } else { 1 }
                    breaksBefore[LeadingTriviaPosition(children[i].Span.Start, indexes)] = breakCount
                }
            }
        }

        // LeadingTriviaPosition returns the position of the first own-line comment directly before the token at
        // position, or position. indexes holds the index of each token by its position. O(c) time for c comments.
        private func LeadingTriviaPosition(position int32, indexes Dictionary[int32, int32]) int32 {
            if !indexes.TryGetValue(position, out var index) {
                return position
            }
            while index > 0 && tokens[index - 1].IsComment && IsStandaloneComment(tokens[index - 1]) {
                index--
            }
            return tokens[index].Token.Position
        }

        private func IsStandaloneComment(token LayoutToken) bool {
            if token.Token.Kind == SyntaxKind.DocumentationCommentToken || token.NewlinesBefore > 0 {
                return true
            }
            let line = tree.Text.GetLineIndex(token.Token.Position)
            let lineStart = tree.Text.Lines[line].Start
            let prefix = tree.Text.ToString(lineStart, token.Token.Position - lineStart)
            return prefix.All(char.IsWhiteSpace)
        }

        private func BuildRange(
            start int32,
            end int32,
            suppressLeadingBreak bool,
            groupSegments bool,
            groupElements bool = false,
            flatIfBlocks bool = false
        ) Doc {
            let completed = List[Doc]()
            let segment = List[Doc]()
            let operandBreaks = List[OperandBreak]()
            var previous LayoutToken? = nil
            var separatorAlreadyEmitted = false
            // Whether the current token is one of the comments that stay behind the code on their line.
            var staysBehind = false
            // Whether the current token stands in the body of a function before its first break.
            var startsBody = false
            // The operand separator before the current run of comments; see OperatorBeforeComment.
            var commentOperator = -1
            // The clause groups of a `for init; cond; post` header, wrapped in one group at its end.
            let clauses = List[Doc]()
            // The index in `clauses` of each break between two clauses.
            let clauseSeparators = List[int32]()
            var output = completed
            var index = start
            while index < end {
                let current = tokens[index]
                let isUncounted = previous != nil && IsBeforeLineComment(previous, index)
                staysBehind = previous != nil && staysBehind || isUncounted && current.NewlinesBefore == 0
                if commentedChains.TryGetValue(current.Token.Position, out var chainStart) &&
                    chainStart == current.Token.Position {
                    // The links of the chain nest from the line on which its receiver ends.
                    segment.Add(Doc.Mark(chainStart))
                }
                if probing && index > start && ifEnds.TryGetValue(index - 1, out var ended) {
                    segment.Add(Doc.Probe(EndProbe(ended)))
                }
                let breakCount = if separatorAlreadyEmitted {
                    0
                } else {
                    GetBreakCount(previous, current, suppressLeadingBreak && index == start)
                }
                if breakCount > 0 {
                    FlushSegment(output, segment, operandBreaks, groupSegments)
                    CloseClauses(completed, clauses, clauseSeparators)
                    output = completed
                    AddLines(completed, LineBefore(index), breakCount)
                    previous = nil
                    startsBody = false
                } else if previous != nil && !separatorAlreadyEmitted {
                    if isUncounted {
                        uncountedComments.Add(current.Token.Position)
                        segment.Add(Doc.Probe(current.Token.Position))
                    }
                    if staysBehind {
                        // A comment stays behind the code on its line, also behind a comma or an operator in a
                        // broken expression: the line break after the comment ends the operand, and the comment
                        // branch nests the operand after it. A break here would move the comment to the next
                        // operand's line.
                        segment.Add(Doc.Comment(" "))
                    } else if isUncounted && IsOperandSeparator(previous) {
                        // A line comment on a line of its own keeps that line, at the indentation of the operand
                        // after it. Behind the operator its width would not count, so a second pass could join what
                        // the first one broke.
                        FlushSegment(output, segment, operandBreaks, groupSegments)
                        output.Add(Doc.Align(SeparatorAnchor(previous), Doc.Nest(4, Doc.HardLine)))
                    } else {
                        if EndsGuard(previous) {
                            // The value is laid out apart from a comparison before it, and indents from the line
                            // on which the guard ends. A wide value still breaks the guard behind `&&` first,
                            // because it then often fits.
                            segment.Add(Doc.Mark(current.Token.Position))
                            operandBreaks.Add(OperandBreak(segment.Count, current.Token.Position, ComparisonLevel - 1))
                        }
                        let level = BreakLevel(previous, current)
                        if level > 0 {
                            let anchor = SeparatorAnchor(if IsGuardKeyword(current) { current } else { previous })
                            operandBreaks.Add(OperandBreak(segment.Count, anchor, level))
                        }
                        // The parameter list breaks before the first comparison of the body does:
                        // `) bool -> left.Name == right.Name &&`.
                        startsBody = IsBodyArrow(previous) || startsBody && (level == 0 || level == ComparisonLevel)
                        segment.Add(
                            if startsBody && level == ComparisonLevel {
                                Doc.LateLine(" ")
                            } else {
                                Separator(previous, current)
                            }
                        )
                    }
                }
                separatorAlreadyEmitted = false
                if anchorStarts.Contains(current.Token.Position) || IsGuardKeyword(current) {
                    segment.Add(Doc.Mark(current.Token.Position))
                }
                // An if-expression stays on one line when it fits: `if c { a } else { b }` (#6584). Each is
                // tried once; a trial lays out its nested if-expressions from their own trials.
                if !(flatIfBlocks && index == start) && IfExpressionEnd(index, end) is {} last {
                    let position = current.Token.Position
                    if probing && triedIfs.Add(position) {
                        ifExpressionTrials++
                        trialDepth++
                        let text = Doc.Render(
                            BuildRange(
                                index,
                                last + 1,
                                suppressLeadingBreak: true,
                                groupSegments: true,
                                flatIfBlocks: true
                            ),
                            int32.MaxValue
                        )
                        trialDepth--
                        if !text.Contains('\n') {
                            flatIfCandidates[position] = text
                        }
                    }
                    if flatIfs.TryGetValue(position, out var flat) ||
                        trialDepth > 0 && flatIfCandidates.TryGetValue(position, out flat) {
                        segment.Add(Doc.Probe(position))
                        segment.Add(Doc.Text(flat))
                        previous = tokens[last]
                        index = last + 1
                        continue
                    }
                    if probing && flatIfCandidates.ContainsKey(position) {
                        segment.Add(Doc.Probe(position))
                        ifEnds[last] = position
                    }
                }
                // One group per list element, with the comma's own break OUTSIDE
                // it. Wadler's rule is that a group breaks its own lines, not its
                // children's, so without this every `.`-chain and `+`-chain inside
                // every argument broke the moment the argument list did — the
                // receiver-per-line shape the migrated tree was full of. Splitting
                // here re-asks "does THIS element fit?" per element, which is the
                // entire reason to have the algebra rather than hand-written
                // break rules.
                //
                // A trailing comma (`{a, b, }`) is not an element boundary: what
                // follows it is the closing delimiter, and a break there leaves a
                // stray space or a blank line in front of the brace.
                if groupElements &&
                    current.Token.Kind == SyntaxKind.CommaToken &&
                    index + 1 < end &&
                    !matchingDelimiters.ContainsKey(index) {
                    segment.Add(Doc.Text(current.Text))
                    // A line comment on the comma's line stays behind its element: the line break
                    // after the comment ends the element, as the break after the comma would.
                    separatorAlreadyEmitted = tokens[index + 1].NewlinesBefore > 0 || !EndsWithLineComment(index + 1)
                    if separatorAlreadyEmitted {
                        FlushSegment(output, segment, operandBreaks, group: true)
                        output.Add(Doc.Line)
                    }
                    previous = current
                    index++
                    continue
                }
                if matchingDelimiters.TryGetValue(index, out var close) && close < end {
                    if flatIfBlocks && current.Parent is BlockExpressionSyntax{Parent: IfExpressionSyntax} {
                        segment.Add(Doc.Text(current.Text + " "))
                        segment.Add(BuildRange(index + 1, close, suppressLeadingBreak: true, groupSegments: true))
                        segment.Add(ClosingBreak(close, Doc.Text(" ")))
                        segment.Add(Doc.Text(tokens[close].Text))
                    } else if current.Token.Kind == SyntaxKind.OpenBraceToken && IsStructuralBrace(current.Parent) {
                        segment.Add(Doc.Text(current.Text))
                        if close == index + 1 {
                            segment.Add(Doc.Text(" "))
                            segment.Add(Doc.Text(tokens[close].Text))
                        } else {
                            FlushSegment(output, segment, operandBreaks, groupSegments || clauses.Count > 0)
                            CloseClauses(completed, clauses, clauseSeparators)
                            output = completed
                            let inner = BuildRange(index + 1, close, suppressLeadingBreak: true, groupSegments: true)
                            completed.Add(
                                Doc.Align(
                                    AnchorOf(current.Parent),
                                    Doc.Concat(Doc.Nest(4, Doc.Concat(Doc.HardLine, inner)), Doc.HardLine)
                                )
                            )
                            segment.Add(Doc.Text(tokens[close].Text))
                        }
                    } else {
                        let inner = BuildRange(
                            index + 1,
                            close,
                            suppressLeadingBreak: true,
                            groupSegments: true,
                            groupElements: true
                        )
                        // A with-expression's update list is padded inside its braces:
                        // `with { X = 10 }`, and `with { }` when empty (ADR-0115 §B.15).
                        let padded = current.Parent is WithExpressionSyntax
                        let edge = ClosingBreak(close, if padded { Doc.Line } else { Doc.SoftLine })
                        // The content nests only when the break after the opening delimiter is used: a list
                        // that stays on its line can still hold a multi-line string, and the lines after
                        // it keep the statement's indentation (#6731).
                        let openBreak = Doc.OwnLine(if padded { " " } else { "" })
                        let content = if MustKeepFirstCollectionElementOnBraceLine(current) {
                            Doc.Nest(4, inner)
                        } else {
                            Doc.Concat(Doc.Nest(4, openBreak), Doc.NestIfBroken(openBreak, 4, inner))
                        }
                        let delimited = Anchored(
                            current,
                            if close == index + 1 {
                                Doc.Concat(
                                    Doc.Text(current.Text),
                                    if padded { Doc.Text(" ") } else { Doc.Empty },
                                    Doc.Text(tokens[close].Text)
                                )
                            } else {
                                Doc.Group(
                                    Doc.Concat(Doc.Text(current.Text), content, edge, Doc.Text(tokens[close].Text))
                                )
                            }
                        )
                        // Keep the member-call prefix in its own group. A block
                        // argument can then break the argument list without also
                        // forcing a short `Console.WriteLine` prefix to break,
                        // while an over-wide short chain can still break at `.`.
                        // The arguments of a grouped prefix nest only when that prefix breaks at its dots.
                        if ShouldGroupMemberCallPrefix(index, close) && segment.Count > 0 {
                            let prefix = GroupMemberCallPrefix(output, segment, operandBreaks)
                            segment.Add(
                                if LinkChain(current) is {} chain && Breaks(chain) {
                                    Doc.NestIfBroken(prefix, 4, delimited)
                                } else {
                                    delimited
                                }
                            )
                        } else if ShouldNestLinkArguments(index, close) {
                            segment.Add(Doc.Nest(4, delimited))
                        } else {
                            segment.Add(delimited)
                        }
                    }
                    previous = tokens[close]
                    index = close + 1
                    continue
                }
                segment.Add(if staysBehind { Doc.Comment(current.Text) } else { Doc.Text(current.Text) })
                // A clause `;` (`for init; cond; post`) ends the clause's group, so a broken
                // condition does not break the operators of the next clause; the last clause gets
                // its group at the body's `{`.
                if current.Token.Kind == SyntaxKind.SemicolonToken && index + 1 < end {
                    FlushSegment(clauses, segment, operandBreaks, group: true)
                    output = clauses
                    // The break between clauses belongs to neither clause's group. CloseClauses
                    // nests it together with the clause after it.
                    if GetBreakCount(current, tokens[index + 1], false) == 0 {
                        clauseSeparators.Add(clauses.Count)
                        clauses.Add(Doc.Line)
                        separatorAlreadyEmitted = true
                    }
                    previous = current
                    index++
                    continue
                }
                if current.IsComment {
                    commentOperator = OperatorBeforeComment(start, index, commentOperator)
                }
                if current.IsLineComment {
                    FlushSegment(output, segment, operandBreaks, groupSegments)
                    // The code that closes the range supplies the newline after a final comment.
                    if index + 1 < end {
                        if commentOperator >= 0 {
                            // The operand after the comment nests as a whole, as after the operator's own break.
                            let operator_ = tokens[commentOperator]
                            let anchor = SeparatorAnchor(operator_)
                            output.Add(Doc.Align(anchor, Doc.Nest(4, Doc.HardLine)))
                            operandBreaks.Add(OperandBreak(segment.Count, anchor, OperatorLevel(operator_)))
                            segment.Add(continuedOperand)
                        } else {
                            output.Add(LineBefore(index + 1))
                        }
                    }
                    previous = nil
                } else {
                    previous = current
                }
                index++
            }
            if probing && end > start && ifEnds.TryGetValue(end - 1, out var lastEnded) {
                segment.Add(Doc.Probe(EndProbe(lastEnded)))
            }
            FlushSegment(output, segment, operandBreaks, groupSegments || groupElements || clauses.Count > 0)
            CloseClauses(completed, clauses, clauseSeparators)
            return Doc.Concat(completed)
        }

        // ClosingBreak returns the break before the closing token at close: a newline after a line
        // comment, which would otherwise include the token, and usual after any other token.
        // O(1) time and space.
        private func ClosingBreak(close int32, usual Doc) Doc -> if tokens[close - 1].IsLineComment {
            Doc.HardLine
        } else {
            usual
        }

        // OperatorBeforeComment returns the index of the operand separator that the comment at index follows,
        // as `&&` in `a && // why` before `b`, also through a run of comments that no blank line divides; -1
        // when there is none. start is the first token of the range, and ofPrevious is the result for the
        // comment before this one. O(1) time.
        private func OperatorBeforeComment(start int32, index int32, ofPrevious int32) int32 {
            if index == start {
                return -1
            }
            let before = tokens[index - 1]
            if before.IsComment && tokens[index].NewlinesBefore == 0 {
                return ofPrevious
            }
            return if IsOperandSeparator(before) { index - 1 } else { -1 }
        }

        // IsBeforeLineComment reports whether the token at index begins the comments up to a line comment, on the
        // line of previous or after a comma or an operand separator, where the layout decides about the newline.
        // A comment after another one belongs to the comments that the first one began. O(c) time for c comments.
        private func IsBeforeLineComment(previous LayoutToken, index int32) bool -> !previous.IsComment &&
            (
                tokens[index].NewlinesBefore == 0 ||
                    previous.Token.Kind == SyntaxKind.CommaToken ||
                    IsOperandSeparator(previous)
            ) &&
            EndsWithLineComment(index)

        // EndsWithLineComment reports whether the line of the token at index has only comments from that token on
        // and ends with a line comment, as in `/* x */ // why`. O(c) time for c comments.
        private func EndsWithLineComment(index int32) bool {
            var last = index
            while tokens[last].IsInlineComment && last + 1 < tokens.Count && tokens[last + 1].NewlinesBefore == 0 {
                last++
            }
            return tokens[last].IsLineComment
        }

        // LineBefore returns the newline before the token at index. In a chain that holds a line comment, the
        // links and their comments nest from the line on which the chain's receiver ends. O(1) time.
        private func LineBefore(index int32) Doc -> if commentedChains.TryGetValue(
            tokens[index].Token.Position,
            out var chainStart
        ) {
            Doc.Align(chainStart, Doc.Nest(4, Doc.HardLine))
        } else {
            Doc.HardLine
        }

        private func GetBreakCount(previous LayoutToken?, current LayoutToken, suppressLeadingBreak bool) int32 {
            if suppressLeadingBreak {
                return 0
            }
            if previous == nil {
                return current.NewlinesBefore
            }
            if !current.IsComment && commentedChains.ContainsKey(current.Token.Position) {
                // The comment breaks the chain, so each of its links gets a line of its own.
                return 1
            }
            if breaksBefore.TryGetValue(current.Token.Position, out var required) {
                return Math.Max(required, current.NewlinesBefore)
            }
            // `;` is a statement terminator everywhere EXCEPT the two clause
            // separators of a C-style `for init; cond; post { … }` header and
            // the one of an `if init; cond { … }` header, where it is a list
            // separator like `,` (ForClauseStatementSyntax, IfStatementSyntax
            // and IfExpressionSyntax are the only nodes that own a `;` as a
            // direct child rather than as the close of a StatementSyntax). SyntaxFacts.IsBreakRequiredBetween
            // is a two-token predicate and cannot see that distinction — only
            // the owning node can — so it is guarded here rather than fixed
            // there, matching how IsCallNullableMarker/IsNullableMarker below
            // already disambiguate a bare token kind by its parent.
            if SyntaxFacts.IsBreakRequiredBetween(previous.Token, current.Token) && !IsHeaderClauseSeparator(previous) {
                return 1
            }
            if !IsOnNewLine(previous, current) {
                return 0
            }
            if current.Token.Kind == SyntaxKind.OpenBraceToken && IsStructuralBrace(current.Parent) {
                return 0
            }
            // At a continuation boundary the LAYOUT owns the break, so the
            // author's newline is dropped and the enclosing group re-derives it.
            // Keeping it emits a hard break at the enclosing indent instead,
            // losing the +4 the group would have used — and that is what made
            // gsfmt non-idempotent on its OWN output: a line it had wrapped with
            // a continuation indent came back without one on the next pass, on
            // 111 of the 3,873 migrated files.
            //
            // `SyntaxFacts.IsBreakLegalBetween` is deliberately not consulted
            // here. It refuses a break before `(`, `{` and `*` because after an
            // EXPRESSION those spell a call, an object initializer and a
            // dereference statement; a two-token predicate cannot see that the
            // token on the left is a comma or a binary operator, which no
            // expression can end with. Joining across a continuation boundary is
            // unconditionally safe, and D4's round-trip check is the backstop.
            if IsContinuationBoundary(previous, current) {
                return 0
            }
            if previous.Token.Kind == SyntaxKind.CloseBraceToken &&
                (
                    current.Token.Kind is SyntaxKind.ElseKeyword or
                        SyntaxKind.CatchKeyword or
                        SyntaxKind.FinallyKeyword or
                        SyntaxKind.WhileKeyword
                ) {
                return 0
            }
            return current.NewlinesBefore
        }

        /// Applies the spacing rule for a token boundary, then re-checks that
        /// the result cannot be re-lexed into a different token stream.
        private func Separator(previous LayoutToken, current LayoutToken) Doc {
            let separator = InlineSeparator(previous, current)
            return if object.ReferenceEquals(separator, Doc.Empty) && WouldFuse(previous.Text, current.Text) {
                Doc.Text(" ")
            } else {
                separator
            }
        }

        // Two tokens the spacing rules want flush against each other must still
        // lex back as those two tokens. `! !on` — a double logical negation the
        // C# corpus produces — collapsed to `!!on`, which is the null-assertion
        // operator: a different program, and a violation of the token-stream
        // invariant that ADR-0179 D4 makes the whole design rest on.
        //
        // Rather than enumerate the lexer's multi-character operators here and
        // go stale the next time one is added, ask the lexer. The pairs that
        // reach this check are few and highly repetitive within one document,
        // so the answers are memoised per format call.
        private func WouldFuse(left string, right string) bool {
            if left.Length == 0 || right.Length == 0 {
                return false
            }
            let key = left + "\u0000" + right
            if fusionCache.TryGetValue(key, out var cached) {
                return cached
            }
            let relexed = SyntaxTree.ParseTokens(left + right)
            let fuses = relexed.Length < 2 ||
                !string.Equals(relexed[0].Text, left, StringComparison.Ordinal) ||
                !string.Equals(relexed[1].Text, right, StringComparison.Ordinal)
            fusionCache[key] = fuses
            return fuses
        }

        // Short chains normally stay flat, but still need a break opportunity
        // when their own tokens exceed the line budget.
        private func BuildMemberChains() {
            for var i = 0; i < tokens.Count; i++ {
                if tokens[i].Token.Kind is not(SyntaxKind.DotToken or SyntaxKind.QuestionDotToken) ||
                    memberChains.ContainsKey(tokens[i].Token.Position) {
                    continue
                }
                let chain = List[int32]()
                let parts = List[int32]()
                var receiverEnd = i
                while receiverEnd > 0 && IsBetweenLinks(tokens[receiverEnd - 1]) {
                    receiverEnd--
                }
                var hasLineComment = AddLinkStart(parts, receiverEnd, i)
                let start = Math.Max(0, i - 1)
                var index = i
                var callContinues = false
                while index < tokens.Count &&
                    (tokens[index].Token.Kind is SyntaxKind.DotToken or SyntaxKind.QuestionDotToken) {
                    chain.Add(index)
                    index++
                    if index < tokens.Count && !IsDelimiterOpen(tokens[index].Token.Kind) {
                        index++
                    }
                    var called = false
                    // The call's nullable marker may follow any group: `a.F?(…)`, `a.F[T]?(…)`.
                    while index < tokens.Count {
                        if IsCallNullableMarker(tokens[index]) {
                            index++
                            continue
                        }
                        if !matchingDelimiters.TryGetValue(index, out var close) {
                            break
                        }
                        called = called || tokens[index].Token.Kind == SyntaxKind.OpenParenthesisToken
                        index = close + 1
                    }
                    if IsLinkDot(index) {
                        let link = NextLink(index)
                        hasLineComment = AddLinkStart(parts, index, link) || hasLineComment
                        index = link
                    }
                    // A call whose result is the receiver of the next link (`a.Select(…).Count()`,
                    // `a.Select[T, U](…).Count()`): generic arguments may come before the call's `(`.
                    callContinues = callContinues || called && IsLinkDot(index)
                }
                var flatWidth = 0
                for var tokenIndex = start; tokenIndex < index; tokenIndex++ {
                    flatWidth += tokens[tokenIndex].Text.Length
                }
                let info = MemberChainInfo(
                    chain.Count,
                    flatWidth > GSharpFormatter.MaxLineWidth,
                    callContinues,
                    hasLineComment
                )
                for dot in chain {
                    memberChains[tokens[dot].Token.Position] = info
                }
                if callContinues {
                    lastLinkDots.Add(tokens[chain[chain.Count - 1]].Token.Position)
                }
                if hasLineComment {
                    for part in parts {
                        commentedChains[tokens[part].Token.Position] = tokens[parts[0]].Token.Position
                    }
                }
            }
        }

        // IsOnNewLine reports whether current begins a line after previous: behind a line comment, whose newline
        // is not in NewlinesBefore, or on a new line of the source. A `!!` closes the operand before it, so only
        // a line comment moves it off the line of that operand.
        private func IsOnNewLine(previous LayoutToken, current LayoutToken) bool -> previous.IsLineComment ||
            current.NewlinesBefore > 0 && current.Token.Kind != SyntaxKind.BangBangToken

        // AddLinkStart adds the indexes of the comments between two links, from start to dot, and of each token
        // that begins a line of the next link: its first token on a new line, otherwise its dot, and a dot on a
        // new line after a comment. It reports whether there is a line comment. O(k) time for k tokens.
        private func AddLinkStart(parts List[int32], start int32, dot int32) bool {
            var begun = false
            var hasLineComment = false
            for var i = start; i <= dot; i++ {
                let token = tokens[i]
                let onNewLine = i > 0 && IsOnNewLine(tokens[i - 1], token)
                let begins = onNewLine && (!begun || tokens[i - 1].IsComment) || i == dot && !begun
                if token.IsComment || begins {
                    parts.Add(i)
                }
                begun = begun || begins
                hasLineComment = hasLineComment || token.IsLineComment
            }
            return hasLineComment
        }

        // A call that is a link of a short member chain keeps its receiver on its
        // line (`child.Diagnostics.PushPremiseIf(`), unless an earlier link is a
        // call that the chain continues from (`entries.Select(…).Aggregate(…)`):
        // that chain lays out link by link, like a long one. A block argument of the last
        // call, which forces a break, keeps the receiver either way
        // (`Console.WriteLine(func … { … })`). O(k) in the argument tokens.
        private func IsLinkDot(index int32) bool {
            let link = NextLink(index)
            return link < tokens.Count && tokens[link].Token.Kind is SyntaxKind.DotToken or SyntaxKind.QuestionDotToken
        }

        // A null assertion or a comment between two links does not end the chain:
        // `a.F()!!.G()`, and `a.F() // c` followed by `.G()` on the next line.
        private func NextLink(index int32) int32 {
            var next = index
            while next < tokens.Count && IsBetweenLinks(tokens[next]) {
                next++
            }
            return next
        }

        private func IsBetweenLinks(token LayoutToken) bool -> token.IsComment ||
            token.Token.Kind == SyntaxKind.BangBangToken

        private func ShouldGroupMemberCallPrefix($open int32, close int32) bool {
            let chain = LinkChain(tokens[$open])
            return chain is {} link &&
                link.Links <= MemberChainBreakThreshold &&
                (!link.CallContinues || HasForcedBreak($open + 1, close) && !IsLinkDot(close + 1))
        }

        // A link of a chain that breaks at its dots: its arguments nest under the
        // link, so they and the closing `)` keep the link's indentation.
        private func ShouldNestLinkArguments($open int32, close int32) bool {
            let chain = LinkChain(tokens[$open])
            return chain is {} link && Breaks(link) && !ShouldGroupMemberCallPrefix($open, close)
        }

        // The chain whose link this `(` opens the arguments of, or nil. Accessors nest to the
        // right (`a.F(x).G(y)` is `a.(F(x).G(y))`), so the call that receives a whole chain,
        // `ChoiceOption(…)` in `ChoiceOption(…).WithAliases(…)`, is the left part of the
        // outermost accessor; it is the chain's receiver, not one of its links.
        private func LinkChain(token LayoutToken) MemberChainInfo? {
            if token.Token.Kind != SyntaxKind.OpenParenthesisToken ||
                !(token.Parent is CallExpressionSyntax{Parent: AccessorExpressionSyntax accessor} call) ||
                object.ReferenceEquals(accessor.LeftPart, call) && !(accessor.Parent is AccessorExpressionSyntax) {
                return nil
            }
            return if memberChains.TryGetValue(accessor.DotToken.Position, out var chain) { chain } else { nil }
        }

        private func Breaks(chain MemberChainInfo) bool {
            return chain.Links >= MemberChainBreakThreshold || chain.ExceedsLineWidth
        }

        // The index of the last token of the if-expression with an `else` that starts at index, when it
        // ends before end; nil otherwise, for an `else if`, which belongs to the first `if` of its chain, and
        // for the tail of a block, which reads as a statement.
        private func IfExpressionEnd(index int32, end int32) int32? {
            let token = tokens[index]
            if token.Token.Kind != SyntaxKind.IfKeyword ||
                !(token.Parent is IfExpressionSyntax{ElseExpression: {}} ifExpression) ||
                ifExpression.Parent is BlockExpressionSyntax ||
                ifExpression.Parent is IfExpressionSyntax{ElseExpression: {} chain} &&
                    object.ReferenceEquals(chain, ifExpression) {
                return nil
            }
            var last = index
            while last + 1 < end && tokens[last + 1].Token.Position < ifExpression.Span.End {
                last++
            }
            return if tokens[last].Token.Span.End == ifExpression.Span.End { last } else { nil }
        }

        private func HasForcedBreak(start int32, end int32) bool {
            return Enumerable.Range(start, end - start).Any((index int32) -> OpensStructuralBrace(tokens[index]))
        }

        // A delimited list indents from the line on which it opens, so the arguments of a call that
        // follows a broken chain or a wrapped assignment target nest under that line.
        private func Anchored(opener LayoutToken, delimited Doc) Doc {
            return Doc.Concat(Doc.Mark(opener.Token.Position), Doc.Align(opener.Token.Position, delimited))
        }

        private func OpensStructuralBrace(token LayoutToken) bool {
            return token.Token.Kind == SyntaxKind.OpenBraceToken &&
                IsStructuralBrace(token.Parent) &&
                !flattenedBraces.Contains(token.Token.Position)
        }

        private func InlineSeparator(previous LayoutToken, current LayoutToken) Doc {
            let left = previous.Token.Kind
            let right = current.Token.Kind
            if left == SyntaxKind.CommaToken {
                return Doc.Line
            }
            if BreakLevel(previous, current) > 0 {
                return Doc.OwnLine(" ")
            }
            // A header clause separator `;` behaves like `,`: a wrap point that
            // flattens to a single space, not a hard terminator. This must be
            // checked before the "no space before `;`" rule below, or the
            // all-empty form (`for ; ; {`, both clauses empty) would have its
            // `right is SemicolonToken` case swallow it.
            if IsHeaderClauseSeparator(previous) {
                return Doc.Nest(4, Doc.Line)
            }
            // An empty initializer clause (`for ; cond; post {`) leaves the
            // for-clause separator directly after the `for` keyword, with no
            // clause token to its left to hug. The "no space before `;`" rule
            // below assumes `;` always closes a preceding expression/clause
            // and would otherwise glue it to the keyword as `for;`.
            if left == SyntaxKind.ForKeyword && IsHeaderClauseSeparator(current) {
                return Doc.Text(" ")
            }
            if right == SyntaxKind.DotToken || right == SyntaxKind.QuestionDotToken {
                // GetBreakCount sets each newline of a chain with a line comment. A soft one here would separate a
                // dot from the `!!` or comment with which its link begins.
                if !memberChains.TryGetValue(current.Token.Position, out var chain) ||
                    !Breaks(chain) ||
                    chain.HasLineComment {
                    return Doc.Empty
                }
                return if lastLinkDots.Contains(current.Token.Position) {
                    Doc.LastLinkBreak(4, Doc.SoftLine)
                } else {
                    Doc.Nest(4, Doc.SoftLine)
                }
            }
            if left == SyntaxKind.DotToken ||
                left == SyntaxKind.QuestionDotToken ||
                left == SyntaxKind.AtToken ||
                left == SyntaxKind.OpenParenthesisToken ||
                left == SyntaxKind.OpenSquareBracketToken ||
                left == SyntaxKind.QuestionOpenBracketToken ||
                right == SyntaxKind.CloseParenthesisToken ||
                right == SyntaxKind.CloseSquareBracketToken ||
                right == SyntaxKind.CommaToken ||
                right == SyntaxKind.SemicolonToken ||
                right == SyntaxKind.DotToken ||
                right == SyntaxKind.QuestionDotToken {
                return Doc.Empty
            }
            // `default(T)` is one operator with a parenthesised operand, not a
            // keyword followed by a parenthesised expression, and that is how it
            // is spelled everywhere else in the repo.
            if right == SyntaxKind.OpenParenthesisToken &&
                (
                    left == SyntaxKind.IdentifierToken ||
                        left == SyntaxKind.DefaultKeyword ||
                        left == SyntaxKind.CloseParenthesisToken ||
                        left == SyntaxKind.CloseSquareBracketToken ||
                        left == SyntaxKind.BangBangToken ||
                        left == SyntaxKind.FuncKeyword && current.Parent is FunctionLiteralExpressionSyntax
                ) {
                return Doc.Empty
            }
            // `callee?(args)` (null-conditional invocation) and `int32?(n)`
            // (nullable conversion call) both hang a `?` off the argument list,
            // and the token alone cannot tell them from the `?:` conditional
            // operator — `CallExpressionSyntax.NullableQuestionToken` can. A
            // space here turns `x?(y)` into `x ? (y)` and the parser then looks
            // for the `:` that never comes, which is precisely how the formatter
            // was rejecting its own output on 28 migrated files.
            if right == SyntaxKind.OpenParenthesisToken && IsCallNullableMarker(previous) {
                return Doc.Empty
            }
            // A type that starts with `[` (`[]T`, `[n]T`) after a name or a parameter
            // list is a separate word: `items []Item`, `func f() []int` (ADR-0020).
            // Index expressions and generic arguments stay glued: their `[` is not the
            // first token of a type clause.
            if StartsTypeClause(current) &&
                (
                    left is SyntaxKind.IdentifierToken or
                        SyntaxKind.UnderscoreKeyword or
                        SyntaxKind.CloseParenthesisToken
                ) {
                return Doc.Text(" ")
            }
            if right == SyntaxKind.OpenSquareBracketToken &&
                (
                    left == SyntaxKind.IdentifierToken ||
                        left == SyntaxKind.ChanKeyword ||
                        left == SyntaxKind.MapKeyword ||
                        left == SyntaxKind.SequenceKeyword ||
                        left == SyntaxKind.CloseParenthesisToken ||
                        left == SyntaxKind.CloseSquareBracketToken ||
                        left == SyntaxKind.BangBangToken
                ) {
                return Doc.Empty
            }
            // The `[` of an index follows any receiver, also a literal: `"abc"[0]`.
            if right == SyntaxKind.QuestionOpenBracketToken ||
                current.Parent is IndexExpressionSyntax && !previous.IsComment {
                return Doc.Empty
            }
            if left == SyntaxKind.CloseSquareBracketToken &&
                (right == SyntaxKind.IdentifierToken || right == SyntaxKind.QuestionToken) {
                return Doc.Empty
            }
            // `expr with { Field = value }` (ADR-0115 §B.15): `with` is a contextual
            // identifier, so the brace rule below would glue it to `{`.
            if right == SyntaxKind.OpenBraceToken && current.Parent is WithExpressionSyntax {
                return Doc.Text(" ")
            }
            if right == SyntaxKind.OpenBraceToken && !IsStructuralBrace(current.Parent) {
                return if left == SyntaxKind.IdentifierToken ||
                    left == SyntaxKind.CloseParenthesisToken ||
                    left == SyntaxKind.CloseSquareBracketToken ||
                    IsNullableMarker(previous) {
                    Doc.Empty
                } else {
                    Doc.Text(" ")
                }
            }
            if right == SyntaxKind.OpenBraceToken {
                return Doc.Text(" ")
            }
            if right == SyntaxKind.ColonToken {
                return if NeedsSpaceBeforeColon(current.Parent) { Doc.Text(" ") } else { Doc.Empty }
            }
            if left == SyntaxKind.ColonToken {
                return Doc.Text(" ")
            }
            if IsPostfix(current) {
                return Doc.Empty
            }
            if IsPrefix(previous) {
                return Doc.Empty
            }
            // A nullable `?` never takes a space before it, and takes one after
            // it only at the END of the type clause it belongs to. The marker is
            // a suffix in `string?` but an infix in `[]?int32`, so "no space on
            // either side" and "no space before, always one after" are both
            // wrong; what actually holds is that no space appears INSIDE a type
            // clause. Suppressing the space unconditionally produced
            // `let root XElement?= XDocument.Parse(…)` — `?=` re-lexes as one
            // token, the file stopped parsing, and D4's round-trip check then
            // discarded the whole file's layout, which is how 15 migrated files
            // silently kept the printer's wrapping.
            if IsNullableMarker(current) || (IsNullableMarker(previous) && current.Parent is TypeClauseSyntax) {
                return Doc.Empty
            }
            return Doc.Text(" ")
        }

        private data struct MemberChainInfo(
            Links int32,
            ExceedsLineWidth bool,
            CallContinues bool,
            HasLineComment bool
        ) : IEquatable[MemberChainInfo] { }

        // A possible line break in a segment: the index of its document, the construct from which the operand after
        // it indents, and how tightly it binds, as BreakLevel returns it.
        private data struct OperandBreak(Index int32, Anchor int32, Level int32) : IEquatable[OperandBreak] { }

        private class LayoutToken {
            init(token SyntaxToken, parent SyntaxNode?, newlinesBefore int32, isLineComment bool, text string) {
                Token = token
                Parent = parent
                NewlinesBefore = newlinesBefore
                IsLineComment = isLineComment
                Text = text
            }

            prop Token SyntaxToken {
                get;
            }

            prop Parent SyntaxNode? {
                get;
            }

            prop NewlinesBefore int32 {
                get;
            }

            prop IsLineComment bool {
                get;
            }

            // IsComment reports whether the token is a comment of any kind.
            prop IsComment bool -> (Token.Kind is SyntaxKind.CommentToken or SyntaxKind.DocumentationCommentToken)

            // IsInlineComment reports whether the token is a block comment without a newline.
            prop IsInlineComment bool -> IsComment && !IsLineComment && !Text.Contains('\n')

            prop Text string {
                get;
            }
        }

        shared {
            private const MemberChainBreakThreshold int32 = 2
            // The level of `??`, whose precedence is 0 because the parser reads it apart from the other operators.
            private const CoalesceLevel int32 = 3
            // The level of `?` and `:` of a conditional expression, which bind looser than every operator.
            private const ConditionalLevel int32 = 2
            // The level of the break before the `when` of a guard.
            private const GuardLevel int32 = 1
            private let ComparisonLevel int32 = PrecedenceLevel(SyntaxKind.EqualsEqualsToken)
            // Above the level of every operator.
            private const PatternLevel int32 = 100

            private func BindTrivia(tree SyntaxTree) List[LayoutToken] {
                let parsedTokens = EnumerateTokens(tree.Root)
                    .Where((token SyntaxToken) -> !token.IsMissing)
                    .GroupBy((token SyntaxToken) -> (token.Position, token.Kind, token.Text))
                    .ToDictionary(
                        (group IGrouping[(Position int32, Kind SyntaxKind, Text string), SyntaxToken]) -> group.Key,
                        (group IGrouping[(Position int32, Kind SyntaxKind, Text string), SyntaxToken]) -> group
                            .First()
                            .Parent
                    )
                let result = List[LayoutToken]()
                var pendingNewlines = 0
                for token in SyntaxTree.ParseTokens(tree.Text) {
                    if token.Kind == SyntaxKind.WhitespaceToken {
                        pendingNewlines += CountNewlines(token.Text)
                        continue
                    }
                    // Parser lowers `++` and `--` to `+=` and `-=` at the same source position (issue #5957).
                    var parent SyntaxNode? = nil
                    if !parsedTokens.TryGetValue((token.Position, token.Kind, token.Text), out parent) {
                        if token.Kind == SyntaxKind.PlusPlusToken {
                            parsedTokens.TryGetValue((token.Position, SyntaxKind.PlusEqualsToken, "+="), out parent)
                        } else if token.Kind == SyntaxKind.MinusMinusToken {
                            parsedTokens.TryGetValue((token.Position, SyntaxKind.MinusEqualsToken, "-="), out parent)
                        }
                    }
                    result.Add(
                        LayoutToken(
                            token,
                            parent,
                            Math.Min(2, pendingNewlines),
                            IsLineComment(token),
                            NormalizeTokenText(token)
                        )
                    )
                    pendingNewlines = 0
                }
                return result
            }

            private func EnumerateTokens(node SyntaxNode) ImmutableArray[SyntaxToken] {
                let result = ImmutableArray.CreateBuilder[SyntaxToken]()
                AddTokens(node, result)
                return result.ToImmutable()
            }

            private func AddTokens(node SyntaxNode, result ImmutableArray[SyntaxToken].Builder) {
                if node is SyntaxToken token {
                    result.Add(token)
                    return
                }
                for child in node.GetChildren() {
                    AddTokens(child, result)
                }
            }

            private func CountNewlines(text string) int32 {
                var count = 0
                for var i = 0; i < text.Length; i++ {
                    if text[i] == '\n' || (text[i] == '\r' && (i + 1 >= text.Length || text[i + 1] != '\n')) {
                        count++
                    }
                }
                return count
            }

            private func IsLineComment(token SyntaxToken) bool -> token.Kind == SyntaxKind.DocumentationCommentToken ||
                (token.Kind == SyntaxKind.CommentToken && token.Text.StartsWith("//", StringComparison.Ordinal))

            func NormalizeTokenText(token SyntaxToken) string -> if IsLineComment(token) {
                TrimLineEnd(token.Text)
            } else {
                token.Text
            }

            private func IsMatching($open SyntaxKind, close SyntaxKind) bool -> (
                $open == SyntaxKind.OpenParenthesisToken && close == SyntaxKind.CloseParenthesisToken
            ) ||
                (
                    ($open == SyntaxKind.OpenSquareBracketToken || $open == SyntaxKind.QuestionOpenBracketToken) &&
                        close == SyntaxKind.CloseSquareBracketToken
                ) ||
                ($open == SyntaxKind.OpenBraceToken && close == SyntaxKind.CloseBraceToken)

            private func IsLineContainer(node SyntaxNode) bool -> node is CompilationUnitSyntax ||
                node is BlockStatementSyntax ||
                node is BlockExpressionSyntax ||
                node is StructDeclarationSyntax ||
                node is InterfaceDeclarationSyntax ||
                node is EnumDeclarationSyntax ||
                node is SharedBlockSyntax ||
                node is SwitchStatementSyntax ||
                node is SwitchExpressionSyntax ||
                node is SelectStatementSyntax ||
                node is PropertyDeclarationSyntax ||
                node is EventDeclarationSyntax ||
                node is AnonymousClassExpressionSyntax

            private func IsLineItem(node SyntaxNode) bool -> node is MemberSyntax ||
                node is StatementSyntax ||
                (node is ExpressionSyntax && node.Parent is BlockExpressionSyntax) ||
                node is SwitchCaseSyntax ||
                node is SwitchExpressionArmSyntax ||
                node is SelectCaseSyntax ||
                node is EnumMemberSyntax ||
                node is PropertyAccessorSyntax ||
                node is EventAccessorSyntax ||
                node is AnonymousClassMemberInitializerSyntax

            private func IsMemberBlankLine(previous SyntaxNode, current SyntaxNode) bool {
                if previous is ImportSyntax && current is ImportSyntax {
                    return false
                }
                if previous is PackageSyntax || previous is ImportSyntax || current is ImportSyntax {
                    return true
                }
                return IsDeclarationMember(previous) && IsDeclarationMember(current)
            }

            private func IsDeclarationMember(node SyntaxNode) bool -> node is MemberSyntax &&
                !(node is GlobalStatementSyntax) &&
                !(node is PackageSyntax) &&
                !(node is ImportSyntax)

            private func IsContinuationBoundary(left LayoutToken, right LayoutToken) bool -> BreakLevel(
                left,
                right
            ) > 0 ||
                IsHeaderClauseSeparator(left) ||
                IsConditionalOperator(right) ||
                IsContinuationBoundary(left.Token.Kind, right.Token.Kind)

            // The `;` separating a for-clause header's init/condition/post, or
            // an `if init; cond` header's initializer from its condition (in
            // both the statement and the expression form, issue #4962), as
            // opposed to a statement-terminating `;` (whose parent is the
            // statement it ends, never one of these nodes directly).
            private func IsHeaderClauseSeparator(token LayoutToken) bool -> token
                .Token
                .Kind == SyntaxKind.SemicolonToken &&
                (
                    token.Parent is ForClauseStatementSyntax ||
                        token.Parent is IfStatementSyntax ||
                        token.Parent is IfExpressionSyntax
                )

            // `case A or B or C:` — G# spells pattern disjunction and conjunction as
            // the contextual identifiers `or` and `and` rather than as operator
            // tokens, so the layout cannot recognise them by `SyntaxKind` the way it
            // recognises `&&` and `||`. `BinaryPatternSyntax` is the node that owns
            // the combinator, and the long `SyntaxKind.X or SyntaxKind.Y or …` arms
            // the translated parser is full of are the last construct in the phase-6
            // inventory with no break point at all.
            private func IsPatternCombinator(token LayoutToken) bool -> token
                .Token
                .Kind == SyntaxKind.IdentifierToken &&
                token.Parent is BinaryPatternSyntax &&
                (
                    string.Equals(token.Token.Text, "or", StringComparison.Ordinal) ||
                        string.Equals(token.Token.Text, "and", StringComparison.Ordinal)
                )

            // The `when` of a `case`, a contextual identifier like `or` and `and`.
            private func IsGuardKeyword(token LayoutToken) bool -> token.Token.Kind == SyntaxKind.IdentifierToken &&
                string.Equals(token.Token.Text, "when", StringComparison.Ordinal) &&
                (token.Parent is SwitchCaseSyntax or SwitchExpressionArmSyntax)

            // The `:` between the guard of an arm and its value. No line break may follow it, but the value is no part
            // of the guard's last operand, so a wide value does not break a short comparison: `when a != nil: value`.
            private func EndsGuard(token LayoutToken) bool -> token.Token.Kind == SyntaxKind.ColonToken &&
                token.Parent is SwitchExpressionArmSyntax arm &&
                arm.Guard != nil

            // The `?` or `:` of a conditional expression. A line breaks behind it, and not before it.
            private func IsConditionalOperator(token LayoutToken) bool -> (
                token.Token.Kind is SyntaxKind.QuestionToken or SyntaxKind.ColonToken
            ) &&
                (token.Parent is ConditionalExpressionSyntax or ConditionalRefArgumentExpressionSyntax)

            // The `->` before the body of a function, which the tree does not hold, unlike the one of a lambda.
            private func IsBodyArrow(token LayoutToken) bool -> token.Token.Kind == SyntaxKind.RightArrowToken &&
                token.Parent == nil

            private func IsOperandSeparator(token LayoutToken) bool -> OperatorLevel(token) > 0

            // BreakLevel returns how tightly the code on both sides of the line break between two tokens belongs
            // together, or 0 when the layout may not break there. The break with the lowest level is taken first:
            // before the guard of a `case`, then behind an operator by its precedence, then in a pattern.
            private func BreakLevel(left LayoutToken, right LayoutToken) int32 -> if IsGuardKeyword(right) {
                GuardLevel
            } else {
                OperatorLevel(left)
            }

            // PrecedenceLevel returns the level of an operator by its precedence. The level below each one is free.
            private func PrecedenceLevel(operator_ SyntaxKind) int32 -> 2 * operator_.GetBinaryOperatorPrecedence() +
                CoalesceLevel

            // IsBindingValue reports whether an expression is the value of an `if let` binding, or an operand of it.
            // The `&&` before the guard ends the value, so a `??` in it binds tighter than `&&`.
            // O(d) time for d operators around the expression.
            private func IsBindingValue(expression BinaryExpressionSyntax) bool {
                var parent = expression.Parent
                while parent is BinaryExpressionSyntax {
                    parent = parent.Parent
                }
                return parent is IfLetBindingClauseSyntax
            }

            // GuardKeyword returns the `when` of the guard that an expression is, or nil for any other node.
            private func GuardKeyword(node SyntaxNode) SyntaxToken? -> switch node.Parent {
                case switchCase is SwitchCaseSyntax
                    when object.ReferenceEquals(switchCase.Guard, node): switchCase.WhenKeyword
                case arm is SwitchExpressionArmSyntax when object.ReferenceEquals(arm.Guard, node): arm.WhenKeyword
                default: nil
            }

            // OperatorLevel returns the level of the line break behind an operator, or 0 for any other token. The
            // conditions of an `if let` are joined by `&&` without a binary expression.
            private func OperatorLevel(token LayoutToken) int32 {
                if IsPatternCombinator(token) {
                    return if token.Token.Text == "or" { PatternLevel } else { PatternLevel + 1 }
                }
                if IsConditionalOperator(token) {
                    return ConditionalLevel
                }
                if token.Token.Kind == SyntaxKind.QuestionQuestionToken &&
                    token.Parent is BinaryExpressionSyntax coalesce &&
                    IsBindingValue(coalesce) {
                    return ComparisonLevel - 1
                }
                let isOperator = token.Parent is BinaryExpressionSyntax ||
                    (token.Token.Kind is SyntaxKind.AmpersandAmpersandToken or SyntaxKind.PipePipeToken)
                return if isOperator { PrecedenceLevel(token.Token.Kind) } else { 0 }
            }

            private func IsContinuationBoundary(
                previous SyntaxKind,
                current SyntaxKind
            ) bool -> previous == SyntaxKind.OpenParenthesisToken ||
                previous == SyntaxKind.OpenSquareBracketToken ||
                previous == SyntaxKind.QuestionOpenBracketToken ||
                previous == SyntaxKind.CommaToken ||
                current == SyntaxKind.CloseParenthesisToken ||
                current == SyntaxKind.CloseSquareBracketToken ||
                current == SyntaxKind.DotToken ||
                current == SyntaxKind.QuestionDotToken

            private func IsDelimiterOpen(kind SyntaxKind) bool -> kind == SyntaxKind.OpenParenthesisToken ||
                kind == SyntaxKind.OpenSquareBracketToken ||
                kind == SyntaxKind.QuestionOpenBracketToken ||
                kind == SyntaxKind.OpenBraceToken

            private func StartsTypeClause(token LayoutToken) bool {
                return token.Token.Kind == SyntaxKind.OpenSquareBracketToken &&
                    token.Parent is TypeClauseSyntax clause &&
                    clause.Span.Start == token.Token.Position
            }

            private func IsStructuralBrace(parent SyntaxNode?) bool -> (
                parent is BlockStatementSyntax or
                    StructDeclarationSyntax or
                    InterfaceDeclarationSyntax or
                    EnumDeclarationSyntax or
                    SharedBlockSyntax or
                    SwitchStatementSyntax or
                    SwitchExpressionSyntax or
                    SelectStatementSyntax or
                    PropertyDeclarationSyntax or
                    EventDeclarationSyntax or
                    BlockExpressionSyntax
            )

            // A single nonliteral element after an explicit constructor call is
            // newline-sensitive in LooksLikeCollectionInitializerBrace. Every
            // other collection shape may use the normal delimiter break.
            private func MustKeepFirstCollectionElementOnBraceLine(token LayoutToken) bool {
                if token.Token.Kind != SyntaxKind.OpenBraceToken ||
                    token.Parent is not CollectionInitializerExpressionSyntax initializer ||
                    initializer.Target is not CallExpressionSyntax call ||
                    call.OpenParenthesisToken.Position == call.CloseParenthesisToken.Position ||
                    initializer.Elements.Count != 1 {
                    return false
                }
                return (
                    initializer.Elements[0] is ExpressionCollectionElementSyntax and
                        {Expression: not LiteralExpressionSyntax}
                )
            }

            private func NeedsSpaceBeforeColon(parent SyntaxNode?) bool -> (
                parent is StructDeclarationSyntax or
                    InterfaceDeclarationSyntax or
                    ConstructorDeclarationSyntax or
                    ConditionalExpressionSyntax or
                    ConditionalRefArgumentExpressionSyntax
            )

            private func IsPostfix(token LayoutToken) bool -> token.Token.Kind == SyntaxKind.BangBangToken ||
                IsPostfixIncrementDecrement(token) ||
                (
                    token.Token.Kind == SyntaxKind.QuestionToken &&
                        (IsNullableMarker(token) || IsCallNullableMarker(token))
                )

            private func IsPrefix(token LayoutToken) bool {
                // `!!` is a postfix operator that the parser stores in a UnaryExpressionSyntax (issue #6767).
                if token.Token.Kind == SyntaxKind.BangBangToken {
                    return false
                }
                if (
                    token.Parent is UnaryExpressionSyntax or
                        FromEndIndexExpressionSyntax or
                        SpreadElementExpressionSyntax
                ) {
                    return true
                }
                if IsPrefixIncrementDecrement(token) {
                    return true
                }
                return (token.Token.Kind is SyntaxKind.BangToken or SyntaxKind.AtToken) ||
                    (
                        (
                            token.Token.Kind is SyntaxKind.StarToken or
                                SyntaxKind.AmpersandToken or
                                SyntaxKind.EllipsisToken
                        ) &&
                            (token.Parent is TypeClauseSyntax or ParameterSyntax)
                    )
            }

            private func IsPrefixIncrementDecrement(token LayoutToken) bool -> (
                token.Token.Kind is SyntaxKind.PlusPlusToken or SyntaxKind.MinusMinusToken
            ) &&
                TryGetIncrementDecrementParts(token.Parent) is IncrementDecrementParts parts &&
                parts.OperatorToken.Position < parts.Target.Span.Start

            private func IsPostfixIncrementDecrement(token LayoutToken) bool -> (
                token.Token.Kind is SyntaxKind.PlusPlusToken or SyntaxKind.MinusMinusToken
            ) &&
                TryGetIncrementDecrementParts(token.Parent) is IncrementDecrementParts parts &&
                parts.Target.Span.Start < parts.OperatorToken.Position

            private func IsNullableMarker(token LayoutToken) bool -> token.Token.Kind == SyntaxKind.QuestionToken &&
                token.Parent is TypeClauseSyntax or TypeParameterSyntax

            // The `?` of `callee?(args)` (null-conditional invocation) and of
            // `int32?(n)` (nullable conversion call). Token kind alone cannot
            // separate these from the `?:` conditional operator — only the owning
            // node can, and `CallExpressionSyntax.NullableQuestionToken` is the
            // node that owns them. Both sides of this `?` must stay tight: `x ?(y)`
            // and `x? (y)` each re-parse as a conditional expression whose `:` is
            // missing, which is how gsfmt was rejecting its own output on 28 files
            // of the migrated tree and silently keeping the printer's layout.
            private func IsCallNullableMarker(token LayoutToken) bool -> token.Token.Kind == SyntaxKind.QuestionToken &&
                token.Parent is CallExpressionSyntax

            // continuedOperand stands in a segment for the line break after a line comment behind an operand
            // separator, which the comment branch adds before the segment, so that FlushSegment nests the operand
            // after the comment as a whole. It renders nothing.
            private let continuedOperand Doc = Doc.Nest(4, Doc.Empty)

            private func FlushSegment(completed List[Doc], segment List[Doc], breaks List[OperandBreak], group bool) {
                if segment.Count == 0 {
                    return
                }
                completed.Add(
                    if breaks.Count > 0 {
                        // Keep operand groups inside the enclosing line or list-element group.
                        let operands = Operands(segment, breaks, 0, segment.Count)
                        if group {
                            Doc.Group(operands, LastConditionBreak(segment, breaks))
                        } else {
                            operands
                        }
                    } else if group {
                        Doc.GroupLinks(segment)
                    } else {
                        Doc.Concat(segment)
                    }
                )
                segment.Clear()
                breaks.Clear()
            }

            // Operands lays out the documents of segment from start to end, which hold breaks: the breaks of the
            // lowest level divide them into operands, and each operand with breaks of its own is a group, so
            // `a <= b && c` breaks behind `&&` before it breaks behind `<=`.
            // O(l * n) time for n documents and breaks of l levels, of which there are at most ten.
            private func Operands(segment List[Doc], breaks List[OperandBreak], start int32, end int32) Doc {
                let level = breaks.Min((item OperandBreak) -> item.Level)
                let operands = List[Doc]()
                let inner = List[OperandBreak]()
                var begin = start
                var before OperandBreak? = nil
                for item in breaks {
                    if item.Level > level {
                        inner.Add(item)
                        continue
                    }
                    operands.Add(Operand(segment, before, inner, begin, item.Index, isSingle: false))
                    inner.Clear()
                    before = item
                    begin = item.Index + 1
                }
                operands.Add(Operand(segment, before, inner, begin, end, isSingle: operands.Count == 1))
                return Doc.Concat(operands)
            }

            // LastConditionBreak returns the last break of a group of conditions, through which it is measured: a
            // condition behind a string with newlines still has to fit. It returns nil for operators that bind
            // tighter, because the parts of a text, `a` + name + `b`, stay together, and for the newline after a line
            // comment, which is always used.
            // O(n) time for n breaks.
            private func LastConditionBreak(segment List[Doc], breaks List[OperandBreak]) Doc? {
                let level = breaks.Min((item OperandBreak) -> item.Level)
                let last = segment[breaks.FindLast((item OperandBreak) -> item.Level == level).Index]
                return if level >= ComparisonLevel || object.ReferenceEquals(last, continuedOperand) {
                    nil
                } else {
                    last
                }
            }

            // Operand lays out one operand with the break before it. A right operand nests when that break is used,
            // so a chain that breaks inside the operand indents its links from the operand, not from the statement.
            private func Operand(
                segment List[Doc],
                before OperandBreak?,
                breaks List[OperandBreak],
                start int32,
                end int32,
                isSingle bool
            ) Doc {
                let operand = if breaks.Count > 0 {
                    Doc.InnerGroup(Operands(segment, breaks, start, end), LastConditionBreak(segment, breaks))
                } else {
                    Doc.GroupLinks(segment.GetRange(start, end - start))
                }
                if before is not OperandBreak used {
                    return operand
                }
                // The line break of a comment behind the operator is always used.
                let lineBreak = segment[used.Index]
                let nested = Doc.Align(
                    used.Anchor,
                    if object.ReferenceEquals(lineBreak, continuedOperand) {
                        Doc.Nest(4, operand)
                    } else {
                        Doc.Concat(Doc.Nest(4, lineBreak), Doc.NestIfBroken(lineBreak, 4, operand))
                    }
                )
                // The right operand of a single operator stays behind it when it fits there, also after a left
                // operand of several lines: `) != nil`. The breaks of a chain are used together, and the ones
                // behind `&&`, `||` and `??` always are, so that each condition starts a line.
                return if isSingle && used.Level >= ComparisonLevel { Doc.InnerGroup(nested) } else { nested }
            }

            // GroupMemberCallPrefix puts the member-call prefix in its own group. In an operand after a
            // separator, the group stays in the segment, so that the argument list belongs to the same
            // nested operand as its callee. It returns the prefix group.
            private func GroupMemberCallPrefix(completed List[Doc], segment List[Doc], breaks List[OperandBreak]) Doc {
                if breaks.Count == 0 {
                    FlushSegment(completed, segment, breaks, group: true)
                    return completed[completed.Count - 1]
                }
                let start = breaks[breaks.Count - 1].Index + 1
                let prefix = Doc.GroupLinks(segment.GetRange(start, segment.Count - start))
                segment.RemoveRange(start, segment.Count - start)
                segment.Add(prefix)
                return prefix
            }

            // CloseClauses adds the clause groups of a header as one group, so that the header
            // breaks between its clauses only when it does not fit on one line. Each clause after
            // a separator is nested together with the separator, so that a break inside the clause
            // indents from the clause, not from the statement.
            // O(c) time and space, where c is the number of clause documents.
            private func CloseClauses(completed List[Doc], clauses List[Doc], separators List[int32]) {
                if clauses.Count == 0 {
                    return
                }
                let bounds = separators.Append(clauses.Count).ToList()
                let parts = List[Doc](bounds.Count)
                parts.Add(Doc.Concat(clauses.GetRange(0, bounds[0])))
                for var i = 0; i < separators.Count; i++ {
                    parts.Add(Doc.Nest(4, Doc.Concat(clauses.GetRange(bounds[i], bounds[i + 1] - bounds[i]))))
                }
                completed.Add(Doc.Group(Doc.Concat(parts)))
                clauses.Clear()
                separators.Clear()
            }

            private func AddLines(completed List[Doc], line Doc, count int32) {
                completed.Add(line)
                if count > 1 {
                    completed.Add(line)
                }
            }
        }
    }

    private const MaxLineWidth int32 = 120
    private const MaxDiffTraceEntries int64 = 8_000_000

    /// Formats a complete source document.
    /// @param text The source document.
    /// @returns The canonical text, edits, and any diagnostics.
    func Format(text SourceText) FormatResult {
        ArgumentNullException.ThrowIfNull(text, paramName: "text")
        return FormatCore(text, span: nil)
    }

    /// Formats the source changes intersecting a requested span.
    /// @param text The source document.
    /// @param span The requested source span.
    /// @returns The canonical text, intersecting edits, and any diagnostics.
    func Format(text SourceText, span TextSpan) FormatResult {
        var span = span
        ArgumentNullException.ThrowIfNull(text, paramName: "text")
        if span.Start < 0 || span.End > text.Length {
            throw ArgumentOutOfRangeException("span")
        }
        return FormatCore(text, span)
    }

    // The number of if-expressions that formatting text tries on one line, for the tests.
    internal func CountIfExpressionTrials(text SourceText) int32 {
        let builder = LayoutBuilder(SyntaxTree.Parse(text))
        builder.Layout(MaxLineWidth)
        return builder.IfExpressionTrials
    }

    private func FormatCore(original SourceText, span TextSpan?) FormatResult {
        let working = SortImports(original)
        let tree = SyntaxTree.Parse(working)
        if tree.Diagnostics.Any((diagnostic Diagnostic) -> diagnostic.IsError) {
            return FormatResult(nil, ImmutableArray[TextEdit].Empty, tree.Diagnostics, Changed: false)
        }
        let builder = LayoutBuilder(tree)
        let formatted = TrimLineEnd(builder.Layout(MaxLineWidth)) + "\n"
        let formattedText = SourceText.From(formatted, original.FileName)
        let validationDiagnostics = ValidateRoundTrip(working, tree, formattedText)
        if !validationDiagnostics.IsEmpty {
            return FormatResult(nil, ImmutableArray[TextEdit].Empty, validationDiagnostics, Changed: false)
        }
        let originalString = original.ToString()
        if formatted.Replace("\r\n", "\n", StringComparison.Ordinal) ==
            originalString.Replace("\r\n", "\n", StringComparison.Ordinal) {
            return FormatResult(
                if span == nil { formattedText } else { original },
                ImmutableArray[TextEdit].Empty,
                ImmutableArray[Diagnostic].Empty,
                Changed: false
            )
        }
        var edits = CreateLineEdits(originalString, formatted, compareLineContentOnly: span != nil)
        if span is TextSpan requested {
            let requestedLines = ExpandToFullLines(original, requested)
            edits = RestrictEditsToLines(originalString, edits, requestedLines)
            if edits.IsEmpty {
                return FormatResult(
                    original,
                    ImmutableArray[TextEdit].Empty,
                    ImmutableArray[Diagnostic].Empty,
                    Changed: false
                )
            }
        }
        let resultText = if span == nil {
            formattedText
        } else {
            SourceText.From(ApplyEdits(originalString, edits), original.FileName)
        }
        return FormatResult(resultText, edits, ImmutableArray[Diagnostic].Empty, Changed: true)
    }

    private func SortImports(original SourceText) SourceText {
        let tree = SyntaxTree.Parse(original)
        if tree.Diagnostics.Any((diagnostic Diagnostic) -> diagnostic.IsError) {
            return original
        }
        let imports = tree.Root.Members.OfType[ImportSyntax]().ToArray()
        if imports.Length < 2 {
            return original
        }
        let localNames = imports
            .Select(
                ($import ImportSyntax) -> $import.AliasIdentifier?.ValueText ??
                    (if $import.Identifiers.Length == 0 { string.Empty } else { $import.Identifiers[^1].ValueText })
            )
            .ToArray()
        if localNames
            .GroupBy((name string) -> name, StringComparer.Ordinal)
            .Any((group IGrouping[string, string]) -> group.Count() > 1) {
            return original
        }
        let source = original.ToString()
        for var i = 1; i < imports.Length; i++ {
            let gap = source.Substring(imports[i - 1].Span.End, imports[i].Span.Start - imports[i - 1].Span.End)
            if gap.Any((character char) -> !char.IsWhiteSpace(character)) {
                return original
            }
        }
        // A comment is not part of an import's span, so one at either end of
        // the block would stay put while the lines move, re-attaching it to
        // another import. The round-trip check compares comments as an
        // unordered set and cannot see that, so refuse to sort instead.
        let firstLine = Math.Max(0, original.GetLineIndex(imports[0].Span.Start) - 1)
        let lastLine = original.GetLineIndex(imports[^1].Span.End)
        let blockStart = original.Lines[firstLine].Start
        let blockEnd = original.Lines[lastLine].SpanIncludingLineBreak.End
        if SyntaxTree
            .ParseTokens(original)
            .Any(
                (token SyntaxToken) -> (
                    token.Kind is SyntaxKind.CommentToken or SyntaxKind.DocumentationCommentToken
                ) &&
                    token.Span.Start >= blockStart &&
                    token.Span.Start < blockEnd
            ) {
            return original
        }
        let lines = imports
            .Select(($import ImportSyntax) -> source.Substring($import.Span.Start, $import.Span.Length).Trim())
            .OrderBy((line string) -> line, StringComparer.Ordinal)
            .ToArray()
        if lines.SequenceEqual(
            imports.Select(($import ImportSyntax) -> source.Substring($import.Span.Start, $import.Span.Length).Trim()),
            StringComparer.Ordinal
        ) {
            return original
        }
        let start = imports[0].Span.Start
        let end = imports[^1].Span.End
        let sorted = string.Join("\n", lines)
        return SourceText.From(source.Substring(0, start) + sorted + source.Substring(end), original.FileName)
    }

    private func ValidateRoundTrip(input SourceText, inputTree SyntaxTree, formatted SourceText) ImmutableArray[
        Diagnostic
    ] {
        let formattedTree = SyntaxTree.Parse(formatted)
        if formattedTree.Diagnostics.Any((diagnostic Diagnostic) -> diagnostic.IsError) {
            return formattedTree.Diagnostics
        }
        if !AreTreesEquivalent(inputTree.Root, formattedTree.Root) ||
            !SignificantTokens(input).SequenceEqual(SignificantTokens(formatted), StringComparer.Ordinal) ||
            !Comments(input).SequenceEqual(Comments(formatted), StringComparer.Ordinal) {
            let location = TextLocation(input, TextSpan(0, 0))
            return ImmutableArray.Create(
                Diagnostic(
                    location,
                    "GSF0001",
                    DiagnosticSeverity.Error,
                    "Formatting was rejected because it changed the parsed program or source comments."
                )
            )
        }
        return ImmutableArray[Diagnostic].Empty
    }

    // Compare increment/decrement nodes by child role instead of source-ordered child dump.
    // Parser places the synthetic `1` at `op.Span.End`, so whitespace after prefix `++`/`--`
    // flips `Value` and `Target` in `SyntaxNode.ToString()` (issue #5957).
    private func AreTreesEquivalent(leftRoot SyntaxNode, rightRoot SyntaxNode) bool {
        let pending = Stack[(Left SyntaxNode, Right SyntaxNode)]()
        pending.Push((leftRoot, rightRoot))
        while pending.Count > 0 {
            let pair = pending.Pop()
            let left = pair.Left
            let right = pair.Right
            if left.Kind != right.Kind {
                return false
            }
            if left is SyntaxToken leftToken {
                if right is not SyntaxToken rightToken {
                    return false
                }
                if leftToken.IsMissing != rightToken.IsMissing ||
                    (leftToken.Value == nil) != (rightToken.Value == nil) ||
                    !string.Equals(
                        leftToken.Value?.ToString(),
                        rightToken.Value?.ToString(),
                        StringComparison.Ordinal
                    ) {
                    return false
                }
                continue
            }
            if right is SyntaxToken {
                return false
            }
            if TryGetIncrementDecrementParts(left) is IncrementDecrementParts leftParts {
                if TryGetIncrementDecrementParts(right) is not IncrementDecrementParts rightParts {
                    return false
                }
                if leftParts.ReturnsPreviousValue != rightParts.ReturnsPreviousValue {
                    return false
                }
                pending.Push((leftParts.Value, rightParts.Value))
                pending.Push((leftParts.OperatorToken, rightParts.OperatorToken))
                pending.Push((leftParts.Target, rightParts.Target))
                continue
            }
            if TryGetIncrementDecrementParts(right) != nil {
                return false
            }
            let leftChildren = left.GetChildren().ToArray()
            let rightChildren = right.GetChildren().ToArray()
            if leftChildren.Length != rightChildren.Length {
                return false
            }
            for var i = leftChildren.Length - 1; i >= 0; i-- {
                pending.Push((leftChildren[i], rightChildren[i]))
            }
        }
        return true
    }

    private func TryGetIncrementDecrementParts(node SyntaxNode?) IncrementDecrementParts? {
        if node is EventSubscriptionExpressionSyntax eventSub && eventSub.IsIncrementDecrement {
            return IncrementDecrementParts(
                eventSub.LeftHandSide,
                eventSub.OperatorToken,
                eventSub.Value,
                eventSub.ReturnsPreviousValue
            )
        }
        if node is CompoundIndexAssignmentExpressionSyntax indexAssign && indexAssign.IsIncrementDecrement {
            return IncrementDecrementParts(
                indexAssign.Target,
                indexAssign.OperatorToken,
                indexAssign.Value,
                indexAssign.ReturnsPreviousValue
            )
        }
        if node is IndirectCompoundAssignmentExpressionSyntax indirectAssign && indirectAssign.IsIncrementDecrement {
            return IncrementDecrementParts(
                indirectAssign.Target,
                indirectAssign.OperatorToken,
                indirectAssign.Value,
                indirectAssign.ReturnsPreviousValue
            )
        }
        return nil
    }

    private func SignificantTokens(text SourceText) ImmutableArray[string] {
        let result = ImmutableArray.CreateBuilder[string]()
        for token in SyntaxTree.ParseTokens(text) {
            if (
                token.Kind is SyntaxKind.WhitespaceToken or
                    SyntaxKind.CommentToken or
                    SyntaxKind.DocumentationCommentToken
            ) {
                continue
            }
            result.Add((int32(token.Kind)).ToString(CultureInfo.InvariantCulture) + "\u0000" + token.ValueText)
        }
        return result.ToImmutable()
    }

    private func Comments(text SourceText) ImmutableArray[string] -> SyntaxTree
        .ParseTokens(text)
        .Where((token SyntaxToken) -> (token.Kind is SyntaxKind.CommentToken or SyntaxKind.DocumentationCommentToken))
        .Select((token SyntaxToken) -> LayoutBuilder.NormalizeTokenText(token))
        .OrderBy((comment string) -> comment, StringComparer.Ordinal)
        .ToImmutableArray()

    // TrimLineEnd removes the blanks and line breaks at the end of text. The canonical form has no trailing
    // whitespace (ADR-0179 D2), also at the end of a line comment, so the layout writes each comment without
    // them, and the round-trip check compares the comments without them. O(n) time.
    private func TrimLineEnd(text string) string -> text.TrimEnd(' ', '\t', '\r', '\n')

    private func CreateLineEdits(original string, formatted string, compareLineContentOnly bool) ImmutableArray[
        TextEdit
    ] {
        let originalLines = SplitLines(original)
        let formattedLines = SplitLines(formatted)
        let operations List[DiffOperation]? = DiffLines(originalLines, formattedLines, compareLineContentOnly)
        if operations == nil {
            return ImmutableArray.Create(TextEdit(TextSpan(0, original.Length), formatted))
        }
        let offsets = [originalLines.Length + 1]int32
        for var i = 0; i < originalLines.Length; i++ {
            offsets[i + 1] = offsets[i] + originalLines[i].Length
        }
        let edits = ImmutableArray.CreateBuilder[TextEdit]()
        var originalIndex = 0
        var hunkStart = -1
        var deletedLines = 0
        let replacement = StringBuilder()
        let Flush = func() {
            if hunkStart < 0 {
                return
            }
            let start = offsets[hunkStart]
            let end = offsets[hunkStart + deletedLines]
            edits.Add(TextEdit(TextSpan.FromBounds(start, end), replacement.ToString()))
            hunkStart = -1
            deletedLines = 0
            replacement.Clear()
        }
        for operation in operations {
            switch operation.Kind {
                case DiffKind.Equal {
                    Flush()
                    originalIndex++
                }
                case DiffKind.Delete {
                    hunkStart = if hunkStart < 0 { originalIndex } else { hunkStart }
                    deletedLines++
                    originalIndex++
                }
                case DiffKind.Insert {
                    hunkStart = if hunkStart < 0 { originalIndex } else { hunkStart }
                    replacement.Append(operation.Text)
                }
            }
        }
        Flush()
        return if edits.Count == 0 {
            ImmutableArray.Create(TextEdit(TextSpan(0, original.Length), formatted))
        } else {
            edits.ToImmutable()
        }
    }

    private func ApplyEdits(source string, edits ImmutableArray[TextEdit]) string {
        var source = source
        for var i = edits.Length - 1; i >= 0; i-- {
            var edit = edits[i]
            source = source.Substring(0, edit.Span.Start) + edit.NewText + source.Substring(edit.Span.End)
        }
        return source
    }

    private func RestrictEditsToLines(
        original string,
        edits ImmutableArray[TextEdit],
        requestedLines TextSpan
    ) ImmutableArray[TextEdit] {
        var requestedLines = requestedLines
        let originalLines = SplitLines(original)
        let offsets = [originalLines.Length + 1]int32
        for var i = 0; i < originalLines.Length; i++ {
            offsets[i + 1] = offsets[i] + originalLines[i].Length
        }
        let requestedStart = FindLineBoundary(offsets, requestedLines.Start)
        let requestedEnd = FindLineBoundary(offsets, requestedLines.End)
        let result = ImmutableArray.CreateBuilder[TextEdit]()
        for edit in edits {
            let editStart = FindLineBoundary(offsets, edit.Span.Start)
            let editEnd = FindLineBoundary(offsets, edit.Span.End)
            let deletedLineCount = editEnd - editStart
            let replacementLines = SplitLines(edit.NewText)
            if deletedLineCount == 0 {
                if editStart >= requestedStart && editStart < requestedEnd {
                    result.Add(edit)
                }
                continue
            }
            let selectedStart = Math.Max(editStart, requestedStart)
            let selectedEnd = Math.Min(editEnd, requestedEnd)
            if selectedStart >= selectedEnd {
                continue
            }
            if replacementLines.Length == deletedLineCount {
                let replacementStart = selectedStart - editStart
                result.Add(
                    TextEdit(
                        TextSpan.FromBounds(offsets[selectedStart], offsets[selectedEnd]),
                        string.Concat(replacementLines.Skip(replacementStart).Take(selectedEnd - selectedStart))
                    )
                )
            } else if replacementLines.Length == 0 {
                result.Add(TextEdit(TextSpan.FromBounds(offsets[selectedStart], offsets[selectedEnd]), string.Empty))
            } else if editStart >= requestedStart && editEnd <= requestedEnd {
                result.Add(edit)
            }
        }
        return result.ToImmutable()
    }

    private func FindLineBoundary(offsets []int32, position int32) int32 {
        for var i = 0; i < offsets.Length; i++ {
            if offsets[i] == position {
                return i
            }
        }
        throw InvalidOperationException("Formatter edits must align to complete source lines.")
    }

    private func SplitLines(text string) []string {
        let lines = List[string]()
        var start = 0
        for var i = 0; i < text.Length; i++ {
            // `SourceText` treats a lone CR as a line break, so this must too:
            // the line starts it produces are matched against these offsets.
            if text[i] != '\n' && !(text[i] == '\r' && (i + 1 >= text.Length || text[i + 1] != '\n')) {
                continue
            }
            lines.Add(text.Substring(start, i - start + 1))
            start = i + 1
        }
        if start < text.Length {
            lines.Add(text.Substring(start))
        }
        return lines.ToArray()
    }

    private func DiffLines(original []string, formatted []string, compareLineContentOnly bool) List[DiffOperation]? {
        let maximum = original.Length + formatted.Length
        let offset = maximum + 1
        let frontier = Enumerable.Repeat(-1, (maximum * 2) + 3).ToArray()
        frontier[offset + 1] = 0
        let trace = List[[]int32]()
        var distance = 0
        for ; distance <= maximum; distance++ {
            // The trace keeps one frontier per edit-distance step, so a large
            // file whose every line changes would need O(D * (N + M)) ints.
            // Give up instead and let the caller fall back to replacing the
            // whole document.
            if int64(trace.Count) * int64(frontier.Length) > MaxDiffTraceEntries {
                return nil
            }
            trace.Add(cast[[]int32](frontier.Clone()))
            for var diagonal = -distance; diagonal <= distance; diagonal += 2 {
                let frontierIndex = offset + diagonal
                var x = if diagonal == -distance ||
                    (diagonal != distance && frontier[frontierIndex - 1] < frontier[frontierIndex + 1]) {
                    frontier[frontierIndex + 1]
                } else {
                    frontier[frontierIndex - 1] + 1
                }
                var y = x - diagonal
                while x < original.Length &&
                    y < formatted.Length &&
                    LinesEqual(original[x], formatted[y], compareLineContentOnly) {
                    x++
                    y++
                }
                frontier[frontierIndex] = x
                if x >= original.Length && y >= formatted.Length {
                    return BacktrackDiff(trace, original, formatted, distance, offset)
                }
            }
        }
        throw InvalidOperationException("Line diff did not converge.")
    }

    private func LinesEqual(left string, right string, compareContentOnly bool) bool -> string.Equals(
        if compareContentOnly { left.TrimEnd('\r', '\n') } else { left },
        if compareContentOnly { right.TrimEnd('\r', '\n') } else { right },
        StringComparison.Ordinal
    )

    private func BacktrackDiff(
        trace List[[]int32],
        original []string,
        formatted []string,
        distance int32,
        offset int32
    ) List[DiffOperation] {
        var x = original.Length
        var y = formatted.Length
        let reversed = List[DiffOperation]()
        for var depth = distance; depth >= 0; depth-- {
            let frontier = trace[depth]
            let diagonal = x - y
            let previousDiagonal = if diagonal == -depth ||
                (diagonal != depth && frontier[offset + diagonal - 1] < frontier[offset + diagonal + 1]) {
                diagonal + 1
            } else {
                diagonal - 1
            }
            let previousX = frontier[offset + previousDiagonal]
            let previousY = previousX - previousDiagonal
            while x > previousX && y > previousY {
                reversed.Add(DiffOperation(DiffKind.Equal, original[x - 1]))
                x--
                y--
            }
            if depth == 0 {
                break
            }
            if x == previousX {
                reversed.Add(DiffOperation(DiffKind.Insert, formatted[previousY]))
                y--
            } else {
                reversed.Add(DiffOperation(DiffKind.Delete, original[previousX]))
                x--
            }
        }
        reversed.Reverse()
        return reversed
    }

    private func ExpandToFullLines(text SourceText, span TextSpan) TextSpan {
        var span = span
        let startLine = text.GetLineIndex(Math.Min(span.Start, Math.Max(0, text.Length - 1)))
        let endPosition = Math.Min(Math.Max(span.Start, span.End), Math.Max(0, text.Length - 1))
        let endLine = text.GetLineIndex(endPosition)
        let end = text.Lines[endLine]
        return TextSpan.FromBounds(text.Lines[startLine].Start, end.Start + end.LengthIncludingLineBreak)
    }
}
