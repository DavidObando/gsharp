package GSharp.Core.Tests.CodeAnalysis.Text

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.IO
import System.Linq
import System.Reflection.Metadata
import System.Runtime.CompilerServices
import System.Security.Cryptography
import System.Text
import Xunit

open class SourceTextTests {
    @Theory
    @InlineData(int32(0))
    @InlineData(int32(1))
    @InlineData(int32(2))
    @InlineData(int32(3))
    @InlineData(int32(4))
    func LoadPreservesOneBomSelectedSourceSnapshot(kind int32) {
        let encoding Encoding = switch kind {
            case 0: UTF8Encoding(true)
            case 1: UnicodeEncoding(false, true)
            case 2: UnicodeEncoding(true, true)
            case 3: UTF32Encoding(false, true)
            default: UTF32Encoding(true, true)
        }
        const text = "let value = b\"\u00E9\"\n"
        let bytes = encoding.GetPreamble().Concat(encoding.GetBytes(text)).ToArray()
        let path = Path.Combine(Environment.CurrentDirectory, "source-snapshot-" + Guid.NewGuid().ToString("N") + ".gs")
        File.WriteAllBytes(path, bytes)
        try {
            let source = SourceText.Load(path)
            File.WriteAllText(path, "replacement")
            Assert.Equal(text, source.ToString())
            Assert.Equal(path, source.FileName)
            Assert.Equal(bytes, source.RawBytes)
        } finally {
            File.Delete(path)
        }
    }

    @Theory
    @InlineData(".", int32(1))
    @InlineData(".\r\n", int32(2))
    @InlineData(".\r\n\r\n", int32(3))
    func SourceText_IncludesLastLine(text string, expectedLineCount int32) {
        let sourceText = SourceText.From(text)
        Assert.Equal(expectedLineCount, sourceText.Lines.Length)
    }

    @Fact
    func SourceText_ToString_WithOutOfRangeBounds_DoesNotThrow() {
        let sourceText = SourceText.From("hello")
        Assert.Equal(string.Empty, sourceText.ToString(2, -33))
        Assert.Equal("llo", sourceText.ToString(2, 100))
        Assert.Equal(string.Empty, sourceText.ToString(100, 5))
        Assert.Equal(string.Empty, sourceText.ToString(-5, 0))
    }

    @Theory
    @InlineData(int32(0))
    @InlineData(int32(1))
    @InlineData(int32(2))
    @InlineData(int32(3))
    @InlineData(int32(4))
    @InlineData(int32(5))
    func Issue6323_Load_AvoidsRetainingRawBytes_WhilePreservingPdbChecksumsAndEmbeddedSources(kind int32) {
        let encoding Encoding = switch kind {
            case 0: UTF8Encoding(false)
            case 1: UTF8Encoding(true)
            case 2: UnicodeEncoding(false, true)
            case 3: UnicodeEncoding(true, true)
            case 4: UTF32Encoding(false, true)
            default: UTF32Encoding(true, true)
        }
        const text = "package main\nfunc main() {\n    let value = \"caf\u00E9\"\n}\n"
        let bytes = encoding.GetPreamble().Concat(encoding.GetBytes(text)).ToArray()
        let expectedHash = SHA256.HashData(bytes)
        let path = Path.Combine(
            Environment.CurrentDirectory,
            "source-no-retain-" + Guid.NewGuid().ToString("N") + ".gs"
        )
        File.WriteAllBytes(path, bytes)
        try {
            let source = SourceText.Load(path)
            File.WriteAllText(path, "mutated-after-load")

            Assert.False(source.HasRetainedRawBytes, "Valid disk-loaded SourceText must not retain raw file byte[].")
            Assert.True(source.IsEncodingValid)
            Assert.Equal(text, source.ToString())
            Assert.Equal(expectedHash, source.GetChecksumSha256().ToArray())
            Assert.Equal(bytes, source.RawBytes)

            // Verify Portable PDB hash and EmbedAllSources remain byte-for-byte identical.
            let compilation = Compilation(SyntaxTree.Parse(source)){
                DebugInformation = DebugInformationOptions{
                    Format: DebugInformationFormat.Portable,
                    EmbedAllSources: true
                }
            }
            using let peStream = MemoryStream()
            using let pdbStream = MemoryStream()
            let emitResult = compilation.Emit(peStream, pdbStream, nil)
            Assert.True(
                emitResult.Success,
                string.Join("\n", emitResult.Diagnostics.Select((d Diagnostic) -> d.Message))
            )
            pdbStream.Position = 0
            using let provider = MetadataReaderProvider.FromPortablePdbStream(pdbStream)
            let reader = provider.GetMetadataReader()
            let docHandle = reader.Documents.Single()
            let doc = reader.GetDocument(docHandle)
            Assert.Equal(expectedHash, reader.GetBlobBytes(doc.Hash))

            let embeddedKind = Guid("0E8A571B-6926-466E-B4AD-8AB04611F5FE")
            let cdiHandle = reader
                .GetCustomDebugInformation(docHandle)
                .Single(
                    (h CustomDebugInformationHandle) -> reader.GetGuid(
                        reader.GetCustomDebugInformation(h).Kind
                    ) == embeddedKind
                )
            let blob = reader.GetBlobBytes(reader.GetCustomDebugInformation(cdiHandle).Value)
            Assert.Equal(bytes, blob.Skip(4).ToArray())
        } finally {
            File.Delete(path)
        }
    }

    @Fact
    func Issue6323_InvalidEncodingFile_StillReportsEncodingDiagnosticAndPreservesRawBytes() {
        let invalidBytes = Encoding
            .UTF8
            .GetBytes("package main\nfunc main() { let x = b\"a")
            .Concat([]uint8{0xFF})
            .Concat(Encoding.UTF8.GetBytes("\" }\n"))
            .ToArray()
        let path = Path.Combine(
            Environment.CurrentDirectory,
            "source-invalid-enc-" + Guid.NewGuid().ToString("N") + ".gs"
        )
        File.WriteAllBytes(path, invalidBytes)
        try {
            let source = SourceText.Load(path)
            Assert.False(source.IsEncodingValid)
            Assert.True(source.HasRetainedRawBytes)
            Assert.Equal(SHA256.HashData(invalidBytes), source.GetChecksumSha256().ToArray())
            Assert.Equal(invalidBytes, source.RawBytes)
            let tree = SyntaxTree.Parse(source)
            Assert.Contains(tree.Diagnostics, (d Diagnostic) -> d.Id == "GS0628" || d.Id == "GS0632")
        } finally {
            File.Delete(path)
        }
    }

    @Fact
    func Issue6323_FromWithMatchingBytes_AllowsInputBufferToBeCollected() {
        let (source, weakBuffer) = CreateSourceTextFromMatchingUtf8Bytes()
        for var i = 0; i < 4; i++ {
            GC.Collect(2, GCCollectionMode.Aggressive, blocking: true, compacting: true)
            GC.WaitForPendingFinalizers()
            GC.Collect(2, GCCollectionMode.Aggressive, blocking: true, compacting: true)
        }
        Assert.False(source.HasRetainedRawBytes)
        Assert.False(weakBuffer.IsAlive, "SourceText.From retained matching raw byte[] buffer.")
        Assert.Equal("package P\nfunc F() int32 -> 1\n", source.ToString())
        Assert.Equal(Encoding.UTF8.GetBytes("package P\nfunc F() int32 -> 1\n"), source.RawBytes)
        GC.KeepAlive(source)
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func CreateSourceTextFromMatchingUtf8Bytes()(Source SourceText, Buffer WeakReference) {
        const text = "package P\nfunc F() int32 -> 1\n"
        let bytes = Encoding.UTF8.GetBytes(text)
        let source = SourceText.From(text, "inline.gs", bytes)
        return (source, WeakReference(bytes))
    }
}
