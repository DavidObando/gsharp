// <copyright file="Doc.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Formatting

import System
import System.Collections.Generic
import System.Linq
import System.Text

/// Small Wadler/Oppen document algebra used by the canonical formatter.
internal abstract class Doc {
    private enum RenderMode {
        Flat,
        Break
    }

    private data struct RenderItem(Indentation int32, Mode RenderMode, Document Doc) : IEquatable[RenderItem] { }

    private open class TextDoc : Doc {
        init(text string) {
            Value = text
        }

        prop Value string {
            get;
        }
    }

    // The text of a line comment, or the blank before it, that does not count in Fits.
    private class CommentDoc : TextDoc {
        init(text string) : base(text) { }
    }

    private open class LineDoc : Doc {
        init(flatText string) {
            FlatText = flatText
        }

        prop FlatText string {
            get;
        }
    }

    // A line at which the check of a group before it does not end, so that group breaks first.
    private class LateLineDoc : LineDoc {
        init(flatText string) : base(flatText) { }
    }

    private class HardLineDoc : Doc { }

    private class ConcatDoc : Doc {
        init(left Doc, right Doc) {
            Left = left
            Right = right
        }

        prop Left Doc {
            get;
        }

        prop Right Doc {
            get;
        }
    }

    private open class NestDoc : Doc {
        init(indentation int32, document Doc) {
            Indentation = indentation
            Document = document
        }

        prop Indentation int32 {
            get;
        }

        prop Document Doc {
            get;
        }
    }

    // The break before the last dot of a chain whose earlier links include a call. GroupLinks finds it by type.
    private class LastLinkBreakDoc : NestDoc {
        init(indentation int32, document Doc) : base(indentation, document) { }
    }

    // Indents Document only when Group, a group or an OwnLine, was laid out broken, so text after
    // it can follow its layout (Prettier's indentIfBreak).
    private class NestIfBrokenDoc : Doc {
        init(group Doc, indentation int32, document Doc) {
            Group = group
            Indentation = indentation
            Document = document
        }

        prop Group Doc {
            get;
        }

        prop Indentation int32 {
            get;
        }

        prop Document Doc {
            get;
        }
    }

    // Records the indentation of the line on which it is rendered, under Key.
    private class MarkDoc : Doc {
        init(key int32) {
            Key = key
        }

        prop Key int32 {
            get;
        }
    }

    // Renders Document from the indentation recorded under Key when that is deeper than the
    // enclosing indentation, so a construct that starts on a continuation line indents from
    // that line.
    private class AlignDoc : Doc {
        init(key int32, document Doc) {
            Key = key
            Document = document
        }

        prop Key int32 {
            get;
        }

        prop Document Doc {
            get;
        }
    }

    // Records the column and the output offset at which it is rendered, under Key.
    private class ProbeDoc : Doc {
        init(key int32) {
            Key = key
        }

        prop Key int32 {
            get;
        }
    }

    private open class GroupDoc : Doc {
        init(document Doc, measuredThrough Doc?) {
            Document = document
            MeasuredThrough = measuredThrough
        }

        prop Document Doc {
            get;
        }

        // A newline inside a text before this document does not end the check whether the group fits.
        prop MeasuredThrough Doc? {
            get;
        }
    }

    // A group that stays flat when the group around it is flat.
    private class InnerGroupDoc : GroupDoc {
        init(document Doc, measuredThrough Doc?) : base(document, measuredThrough) { }
    }

    shared {
        private let _empty Doc = TextDoc(string.Empty)

        prop Empty Doc {
            get {
                return _empty
            }
        }

        private let _line Doc = LineDoc(" ")

        prop Line Doc {
            get {
                return _line
            }
        }

        private let _softLine Doc = LineDoc(string.Empty)

        prop SoftLine Doc {
            get {
                return _softLine
            }
        }

        private let _hardLine Doc = HardLineDoc()

        prop HardLine Doc {
            get {
                return _hardLine
            }
        }

        func Text(text string) Doc -> if string.IsNullOrEmpty(text) { Empty } else { cast[Doc](TextDoc(text)) }

        // Comment is text of a line comment that does not count when a group is measured: breaking the
        // code before the comment cannot make it shorter.
        func Comment(text string) Doc -> CommentDoc(text)

        func Concat(documents IEnumerable[Doc]) Doc {
            var result = Empty
            for document in documents {
                if !object.ReferenceEquals(document, Empty) {
                    result = if object.ReferenceEquals(result, Empty) {
                        document
                    } else {
                        cast[Doc](ConcatDoc(result, document))
                    }
                }
            }
            return result
        }

        func Concat(documents ...Doc) Doc -> Concat(cast[IEnumerable[Doc]](documents))

        func Nest(indentation int32, document Doc) Doc -> if indentation == 0 {
            document
        } else {
            cast[Doc](NestDoc(indentation, document))
        }

        // Group is laid out on one line when it fits. The check ends at the first newline in a text, but not before
        // measuredThrough, a break of the group: the line after such a text has to fit too.
        func Group(document Doc, measuredThrough Doc? = nil) Doc -> GroupDoc(document, measuredThrough)

        // InnerGroup is a part of a group that breaks on its own, but only when the group around it breaks. A Group
        // is measured again there, and can break behind a text with newlines that ended the check of the outer one.
        func InnerGroup(document Doc, measuredThrough Doc? = nil) Doc -> InnerGroupDoc(document, measuredThrough)

        // LastLinkBreak nests document, the break before the last dot of a chain, for GroupLinks.
        func LastLinkBreak(indentation int32, document Doc) Doc -> LastLinkBreakDoc(indentation, document)

        // GroupLinks groups a segment. When it holds a LastLinkBreak, the group is flat only when the lines
        // after each multi-line text before that break fit too; Group stops measuring at the first newline
        // in a text. O(n) time in the documents.
        func GroupLinks(documents List[Doc]) Doc -> GroupDoc(
            Concat(documents),
            documents.LastOrDefault((document Doc) -> document is LastLinkBreakDoc)
        )

        // OwnLine is a line with the layout of Line or SoftLine that NestIfBroken can follow: Line
        // and SoftLine are shared by every place that uses them.
        func OwnLine(flatText string) Doc -> LineDoc(flatText)

        // LateLine is an OwnLine that is used only when breaking the groups before it on its line is not enough.
        func LateLine(flatText string) Doc -> LateLineDoc(flatText)

        // NestIfBroken nests document when group, a group or an OwnLine rendered before it, breaks;
        // flat otherwise.
        func NestIfBroken(group Doc, indentation int32, document Doc) Doc -> NestIfBrokenDoc(
            group,
            indentation,
            document
        )

        // Mark records the indentation of the line on which it is rendered, under key.
        func Mark(key int32) Doc -> MarkDoc(key)

        // Align renders document from the line indentation recorded by Mark(key), or from the
        // enclosing indentation when that is deeper or when no Mark(key) was rendered before it.
        func Align(key int32, document Doc) Doc -> AlignDoc(key, document)

        // Probe records the column and the output offset at which it is rendered, under key, for
        // Render's columns and offsets.
        func Probe(key int32) Doc -> ProbeDoc(key)

        func Render(document Doc, width int32) string -> Render(document, width, nil, nil)

        func Render(
            document Doc,
            width int32,
            columns Dictionary[int32, int32]?,
            offsets Dictionary[int32, int32]?
        ) string {
            let builder = StringBuilder()
            let pending = Stack[RenderItem]()
            pending.Push(RenderItem(0, RenderMode.Break, document))
            var column = 0
            var pendingIndentation = -1
            // The indentation of the current output line, for Mark. O(m) space for m marks.
            var lineIndentation = 0
            let marks = Dictionary[int32, int32]()
            // Groups and lines rendered broken, by identity, for NestIfBroken. O(g) space.
            let brokenGroups = HashSet[Doc](ReferenceEqualityComparer.Instance)
            while pending.Count > 0 {
                let item = pending.Pop()
                switch item.Document {
                    case text is TextDoc {
                        if text.Value.Length > 0 && pendingIndentation >= 0 {
                            builder.Append(' ', pendingIndentation)
                            pendingIndentation = -1
                        }
                        builder.Append(text.Value)
                        let lastNewline = text.Value.LastIndexOf('\n')
                        column = if lastNewline < 0 {
                            column + text.Value.Length
                        } else {
                            text.Value.Length - lastNewline - 1
                        }
                        if lastNewline >= 0 {
                            lineIndentation = 0
                        }
                    }
                    case line is LineDoc {
                        if item.Mode == RenderMode.Flat {
                            if line.FlatText.Length > 0 && pendingIndentation >= 0 {
                                builder.Append(' ', pendingIndentation)
                                pendingIndentation = -1
                            }
                            builder.Append(line.FlatText)
                            column += line.FlatText.Length
                        } else {
                            brokenGroups.Add(line)
                            builder.Append('\n')
                            pendingIndentation = item.Indentation
                            column = item.Indentation
                            lineIndentation = item.Indentation
                        }
                    }
                    case HardLineDoc {
                        builder.Append('\n')
                        pendingIndentation = item.Indentation
                        column = item.Indentation
                        lineIndentation = item.Indentation
                    }
                    case mark is MarkDoc {
                        marks[mark.Key] = lineIndentation
                    }
                    case probe is ProbeDoc {
                        if columns != nil {
                            columns[probe.Key] = column
                        }
                        if offsets != nil {
                            offsets[probe.Key] = builder.Length
                        }
                    }
                    case align is AlignDoc {
                        let anchored = if marks.TryGetValue(align.Key, out var recorded) {
                            Math.Max(item.Indentation, recorded)
                        } else {
                            item.Indentation
                        }
                        pending.Push(RenderItem(anchored, item.Mode, align.Document))
                    }
                    case concat is ConcatDoc {
                        pending.Push(RenderItem(item.Indentation, item.Mode, concat.Right))
                        pending.Push(RenderItem(item.Indentation, item.Mode, concat.Left))
                    }
                    case nest is NestDoc {
                        pending.Push(RenderItem(item.Indentation + nest.Indentation, item.Mode, nest.Document))
                    }
                    case conditional is NestIfBrokenDoc {
                        let broken = brokenGroups.Contains(conditional.Group)
                        pending.Push(
                            RenderItem(
                                item.Indentation + if broken { conditional.Indentation } else { 0 },
                                item.Mode,
                                conditional.Document
                            )
                        )
                    }
                    case group is GroupDoc {
                        let flat = RenderItem(item.Indentation, RenderMode.Flat, group.Document)
                        if item.Mode == RenderMode.Flat && group is InnerGroupDoc ||
                            Fits(width - column, width, flat, group.MeasuredThrough, pending) {
                            pending.Push(flat)
                        } else {
                            brokenGroups.Add(group)
                            pending.Push(RenderItem(item.Indentation, RenderMode.Break, group.Document))
                        }
                    }
                    default {
                        throw InvalidOperationException("Unknown document node.")
                    }
                }
            }
            return builder.ToString()
        }

        // Fits reports whether first and what follows it on its line fit. A text with newlines is measured up to its
        // first one. After a newline in a text before measuredThrough, the check goes on with the next line, which
        // starts at column 0 of width columns.
        // O(n) time and space in the documents measured.
        private func Fits(
            remaining int32,
            width int32,
            first RenderItem,
            measuredThrough Doc?,
            rest Stack[RenderItem]
        ) bool {
            var remaining = remaining
            var endsAtNewline = measuredThrough == nil
            var canBreak = false
            var isAfterFirst = false
            let pending = Stack[RenderItem]()
            var remainingItems = rest.GetEnumerator()
            pending.Push(first)
            while remaining >= 0 {
                if pending.Count == 0 {
                    if !remainingItems.MoveNext() {
                        return true
                    }
                    pending.Push(remainingItems.Current)
                    isAfterFirst = true
                }
                let item = pending.Pop()
                endsAtNewline = endsAtNewline || object.ReferenceEquals(item.Document, measuredThrough)
                switch item.Document {
                    case CommentDoc { }
                    case text is TextDoc {
                        let newline = text.Value.IndexOf('\n')
                        if newline >= 0 {
                            // The text before its first newline stands on the measured line. When it does not fit,
                            // only a line break before it helps.
                            let firstLineWidth = if newline > 0 && text.Value[newline - 1] == '\r' {
                                newline - 1
                            } else {
                                newline
                            }
                            if firstLineWidth > remaining && canBreak {
                                return false
                            }
                            if endsAtNewline {
                                return true
                            }
                            remaining = width
                            canBreak = false
                        }
                        remaining -= text.Value.Length - text.Value.LastIndexOf('\n') - 1
                    }
                    case line is LineDoc {
                        if item.Mode == RenderMode.Flat || line is LateLineDoc {
                            remaining -= line.FlatText.Length
                            canBreak = true
                        } else {
                            return true
                        }
                    }
                    case HardLineDoc {
                        // No layout of first holds a newline on one line. After first, the newline ends the line, also in
                        // a flat list: a text with newlines ends the check of the list before the block of an `if`.
                        return isAfterFirst
                    }
                    case concat is ConcatDoc {
                        pending.Push(RenderItem(item.Indentation, item.Mode, concat.Right))
                        pending.Push(RenderItem(item.Indentation, item.Mode, concat.Left))
                    }
                    case nest is NestDoc {
                        pending.Push(RenderItem(item.Indentation + nest.Indentation, item.Mode, nest.Document))
                    }
                    case conditional is NestIfBrokenDoc {
                        pending.Push(RenderItem(item.Indentation, item.Mode, conditional.Document))
                    }
                    case MarkDoc { }
                    case ProbeDoc { }
                    case align is AlignDoc {
                        pending.Push(RenderItem(item.Indentation, item.Mode, align.Document))
                    }
                    case group is GroupDoc {
                        // Inherit the mode instead of forcing flat. The item under
                        // test arrives flat and stays flat all the way down, which
                        // is what "does this group fit on one line" means; the items
                        // that follow it arrive in break mode, so measuring stops at
                        // the first line break they are still free to take. Forcing
                        // them flat measured the whole remaining statement instead,
                        // and a short leading group — `List[GStatement]` in front of
                        // a long argument list — was broken apart because something
                        // far to its right did not fit.
                        pending.Push(RenderItem(item.Indentation, item.Mode, group.Document))
                    }
                }
            }
            return false
        }
    }
}
