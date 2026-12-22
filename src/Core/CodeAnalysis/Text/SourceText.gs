// <copyright file="SourceText.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Text

import System
import System.Collections.Immutable
import System.IO
import System.Runtime.InteropServices
import System.Security.Cryptography
import System.Text

/// The source text of the compilation target. Represents the document.
class SourceText {
    private enum RawByteStorageKind {
        None,
        Retained,
        Utf8NoBom,
        Utf8Bom,
        Utf16LeBom,
        Utf16BeBom,
        Utf32LeBom,
        Utf32BeBom
    }

    private let text string
    private let rawBytesRetained []?uint8
    private let rawByteChecksum ImmutableArray[uint8]
    private let rawByteKind RawByteStorageKind
    private let encodingIsValid Lazy[bool]

    private init(
        text string,
        fileName string,
        rawByteKind RawByteStorageKind,
        rawByteChecksum ImmutableArray[uint8],
        rawBytesRetained []?uint8,
        isEncodingValid bool
    ) {
        this.text = text
        FileName = fileName
        this.rawByteKind = rawByteKind
        this.rawByteChecksum = rawByteChecksum
        this.rawBytesRetained = rawBytesRetained
        // Capture only the precomputed boolean so encoding validation stays lazy without pinning rawBytes (#6323).
        encodingIsValid = Lazy[bool](() -> isEncodingValid)
        Lines = ParseLines(this, text)
    }

    /// Gets the exact bytes this document was loaded from on disk, when it was
    /// loaded from a file; otherwise `null`. Debuggers compute the source
    /// checksum over these raw bytes (including any byte-order mark), so the PDB
    /// document hash must be derived from them — not from a re-encoded copy of
    /// the decoded text — for on-disk source resolution to succeed.
    prop RawBytes []?uint8 {
        get {
            if rawByteKind == RawByteStorageKind.None {
                return nil
            }
            if rawByteKind == RawByteStorageKind.Retained {
                return rawBytesRetained
            }
            return ReconstructBytes(text, rawByteKind)
        }
    }

    internal prop IsEncodingValid bool -> encodingIsValid.Value

    internal prop HasRetainedRawBytes bool -> rawBytesRetained != nil

    internal func GetChecksumSha256() ImmutableArray[uint8] {
        if !rawByteChecksum.IsDefault {
            return rawByteChecksum
        }
        return ImmutableCollectionsMarshal.AsImmutableArray(SHA256.HashData(Encoding.UTF8.GetBytes(text)))
    }

    internal func GetSourceBytes() []uint8 -> RawBytes ?? Encoding.UTF8.GetBytes(text)

    /// Gets the set of lines contained by this document.
    prop Lines ImmutableArray[TextLine] {
        get;
    }

    /// Gets the length of the document.
    prop Length int32 -> text.Length

    /// Gets the file name.
    prop FileName string {
        get;
    }

    /// Gets the character at the specified document index.
    /// @param index The document index.
    /// @returns The character at that index position in the document.
    prop this[index int32]char -> text[index]

    /// Gets the line index at the specified position in the document.
    /// @param position The position in the document.
    /// @returns The line number for the specified index in the document.
    func GetLineIndex(position int32) int32 {
        var lower = 0
        var upper = Lines.Length - 1
        while lower <= upper {
            let index = lower + ((upper - lower) / 2)
            let start = Lines[index].Start
            if position == start {
                return index
            }
            if start > position {
                upper = index - 1
            } else {
                lower = index + 1
            }
        }
        return lower - 1
    }

    /// Returns the document represented by this source text.
    /// @returns The underlying document.
    override func ToString() string -> text

    /// Returns a new text with [`changes`](paramref) applied (ADR-0227 D1). The new text keeps the
    /// file name of this text and has no raw bytes.
    /// @remarks The changes refer to positions in this text. They must be in position order and
    /// must not overlap. Two insertions at one position are applied in array order.
    /// @param changes The changes to apply.
    /// @returns The changed text, or this text when there is no change.
    func WithChanges(changes ImmutableArray[TextChange]) SourceText {
        if changes.IsDefaultOrEmpty {
            return this
        }
        let builder = StringBuilder(text.Length)
        var position = 0
        for change in changes {
            ArgumentNullException.ThrowIfNull(change)
            let span = change.Span
            if span.Start < position {
                throw ArgumentException("The changes overlap or are not in position order.", nameof(changes))
            }
            if span.End > text.Length {
                throw ArgumentOutOfRangeException(nameof(changes), "A change ends after the end of the text.")
            }
            builder.Append(text, position, span.Start - position)
            builder.Append(change.NewText)
            position = span.End
        }
        builder.Append(text, position, text.Length - position)
        return From(builder.ToString(), FileName)
    }

    /// Returns a subset of the document represented by this source text.
    /// @param start Start index.
    /// @param length Length.
    /// @returns A subset of the underlying document.
    func ToString(start int32, length int32) string {
        var start = start
        var length = length
        if start < 0 {
            start = 0
        }
        if start > text.Length {
            start = text.Length
        }
        if length < 0 {
            length = 0
        }
        if start + length > text.Length {
            length = text.Length - start
        }
        return text.Substring(start, length)
    }

    /// Returns a subset of the document represented by this source text.
    /// @param span The span to include.
    /// @returns A subset of the underlying document.
    func ToString(span TextSpan) string -> ToString(span.Start, span.Length)

    shared {
        private let Utf8BomPreamble []uint8 = []uint8{0xEF, 0xBB, 0xBF}
        private let Utf16LeBomPreamble []uint8 = []uint8{0xFF, 0xFE}
        private let Utf16BeBomPreamble []uint8 = []uint8{0xFE, 0xFF}
        private let Utf32LeBomPreamble []uint8 = []uint8{0xFF, 0xFE, 0x00, 0x00}
        private let Utf32BeBomPreamble []uint8 = []uint8{0x00, 0x00, 0xFE, 0xFF}
        private let StrictUtf8 Encoding = UTF8Encoding(false, true)
        private let StrictUtf16Le Encoding = UnicodeEncoding(false, false, true)
        private let StrictUtf16Be Encoding = UnicodeEncoding(true, false, true)
        private let StrictUtf32Le Encoding = UTF32Encoding(false, false, true)
        private let StrictUtf32Be Encoding = UTF32Encoding(true, false, true)

        /// Loads and decodes one byte snapshot, keeping its SHA-256 checksum and encoding
        /// metadata without retaining full raw disk bytes when the encoding is lossless (#6323).
        /// @param filePath The source file path.
        /// @returns A source document decoded with BOM detection.
        func Load(filePath string) SourceText {
            let bytes = File.ReadAllBytes(filePath)
            let checksum = ImmutableCollectionsMarshal.AsImmutableArray(SHA256.HashData(bytes))
            let kind = DetectBomKind(bytes)
            try {
                let decoded = DecodeStrict(bytes, kind)
                if CanReconstructByteLength(decoded, kind, bytes.Length) {
                    return SourceText(decoded, filePath, kind, checksum, rawBytesRetained: nil, isEncodingValid: true)
                }
                return SourceText(
                    decoded,
                    filePath,
                    RawByteStorageKind.Retained,
                    checksum,
                    rawBytesRetained: bytes,
                    isEncodingValid: true
                )
            } catch (_ DecoderFallbackException) {
                using let stream = MemoryStream(bytes, writable: false)
                using let reader = StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: true)
                return SourceText(
                    reader.ReadToEnd(),
                    filePath,
                    RawByteStorageKind.Retained,
                    checksum,
                    rawBytesRetained: bytes,
                    isEncodingValid: false
                )
            }
        }

        /// Creates a source text document from a string.
        /// @param text The string to wrap with a source text.
        /// @param fileName Optional. The file name associated to this source text.
        /// @param rawBytes Optional. The exact on-disk bytes the text was decoded from. Supplied when
        /// the document originates from a file so the PDB source checksum matches the
        /// bytes a debugger hashes.
        /// @returns A hydrated source text instance.
        func From(text string, fileName string = "", rawBytes []?uint8 = nil) SourceText {
            if rawBytes == nil {
                return SourceText(
                    text,
                    fileName,
                    RawByteStorageKind.None,
                    default(ImmutableArray[uint8]),
                    rawBytesRetained: nil,
                    isEncodingValid: true
                )
            }
            let checksum = ImmutableCollectionsMarshal.AsImmutableArray(SHA256.HashData(rawBytes))
            let kind = DetectBomKind(rawBytes)
            try {
                let decoded = DecodeStrict(rawBytes, kind)
                if string.Equals(decoded, text, StringComparison.Ordinal) &&
                    CanReconstructByteLength(text, kind, rawBytes.Length) {
                    return SourceText(text, fileName, kind, checksum, rawBytesRetained: nil, isEncodingValid: true)
                }
                return SourceText(
                    text,
                    fileName,
                    RawByteStorageKind.Retained,
                    checksum,
                    rawBytesRetained: rawBytes,
                    isEncodingValid: true
                )
            } catch (_ DecoderFallbackException) {
                return SourceText(
                    text,
                    fileName,
                    RawByteStorageKind.Retained,
                    checksum,
                    rawBytesRetained: rawBytes,
                    isEncodingValid: false
                )
            }
        }

        private func DetectBomKind(bytes []uint8) RawByteStorageKind {
            if bytes.Length >= 4 && bytes[0] == 0xFF && bytes[1] == 0xFE && bytes[2] == 0 && bytes[3] == 0 {
                return RawByteStorageKind.Utf32LeBom
            }
            if bytes.Length >= 4 && bytes[0] == 0 && bytes[1] == 0 && bytes[2] == 0xFE && bytes[3] == 0xFF {
                return RawByteStorageKind.Utf32BeBom
            }
            if bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF {
                return RawByteStorageKind.Utf8Bom
            }
            if bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE {
                return RawByteStorageKind.Utf16LeBom
            }
            if bytes.Length >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF {
                return RawByteStorageKind.Utf16BeBom
            }
            return RawByteStorageKind.Utf8NoBom
        }

        private func GetPreamble(kind RawByteStorageKind) []uint8 -> switch kind {
            case RawByteStorageKind.Utf8Bom: Utf8BomPreamble
            case RawByteStorageKind.Utf16LeBom: Utf16LeBomPreamble
            case RawByteStorageKind.Utf16BeBom: Utf16BeBomPreamble
            case RawByteStorageKind.Utf32LeBom: Utf32LeBomPreamble
            case RawByteStorageKind.Utf32BeBom: Utf32BeBomPreamble
            default: Array.Empty[uint8]()
        }

        private func GetEncoding(kind RawByteStorageKind) Encoding -> switch kind {
            case RawByteStorageKind.Utf16LeBom: StrictUtf16Le
            case RawByteStorageKind.Utf16BeBom: StrictUtf16Be
            case RawByteStorageKind.Utf32LeBom: StrictUtf32Le
            case RawByteStorageKind.Utf32BeBom: StrictUtf32Be
            default: StrictUtf8
        }

        private func DecodeStrict(bytes []uint8, kind RawByteStorageKind) string {
            let preambleLength = GetPreamble(kind).Length
            return GetEncoding(kind).GetString(bytes, preambleLength, bytes.Length - preambleLength)
        }

        private func CanReconstructByteLength(text string, kind RawByteStorageKind, expectedLength int32) bool {
            try {
                let preambleLength = GetPreamble(kind).Length
                return preambleLength + GetEncoding(kind).GetByteCount(text) == expectedLength
            } catch (_ EncoderFallbackException) {
                return false
            }
        }

        private func ReconstructBytes(text string, kind RawByteStorageKind) []uint8 {
            let preamble = GetPreamble(kind)
            let encoding = GetEncoding(kind)
            let payloadLength = encoding.GetByteCount(text)
            let result = [preamble.Length + payloadLength]uint8
            if preamble.Length > 0 {
                Buffer.BlockCopy(preamble, 0, result, 0, preamble.Length)
            }
            if payloadLength > 0 {
                encoding.GetBytes(text, 0, text.Length, result, preamble.Length)
            }
            return result
        }

        private func ParseLines(sourceText SourceText, text string) ImmutableArray[TextLine] {
            let result = ImmutableArray.CreateBuilder[TextLine]()
            var position = 0
            var lineStart = 0
            while position < text.Length {
                let lineBreakWidth = GetLineBreakWidth(text, position)
                if lineBreakWidth == 0 {
                    position++
                } else {
                    AddLine(result, sourceText, position, lineStart, lineBreakWidth)
                    position += lineBreakWidth
                    lineStart = position
                }
            }
            if position >= lineStart {
                AddLine(result, sourceText, position, lineStart, 0)
            }
            return result.ToImmutable()
        }

        private func AddLine(
            result ImmutableArray[TextLine].Builder,
            sourceText SourceText,
            position int32,
            lineStart int32,
            lineBreakWidth int32
        ) {
            let lineLength = position - lineStart
            let lineLengthIncludingLineBreak = lineLength + lineBreakWidth
            let line = TextLine(sourceText, lineStart, lineLength, lineLengthIncludingLineBreak)
            result.Add(line)
        }

        private func GetLineBreakWidth(text string, position int32) int32 {
            let c = text[position]
            let l = if position + 1 >= text.Length {
                '\u0000'
            } else {
                text[position + 1]
            }
            if c == '\r' && l == '\n' {
                return 2
            }
            if c == '\r' || c == '\n' {
                return 1
            }
            return 0
        }
    }
}
