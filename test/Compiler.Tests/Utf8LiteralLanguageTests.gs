package GSharp.Compiler.Tests

import GSharp.Tests
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Text
import Xunit

class Utf8LiteralLanguageTests {
    @Fact
    func LiteralHelperUsesItsTargetAssemblyAndMissingHelperStillDiagnoses() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let helper = fixture.CompileCSharp(`namespace System.Runtime.CompilerServices {
public static class RuntimeHelpers {
    public static System.ReadOnlySpan<T> CreateSpan<T>(System.RuntimeFieldHandle handle)
        => throw new System.NotSupportedException();
}
}`, "SplitUtf8Helpers")
        let image = File.ReadAllBytes(typeof(object).Assembly.Location)
        using let coreStream = MemoryStream(image)
        using let corePe = PEReader(coreStream)
        let coreReader = corePe.GetMetadataReader()
        let helperDefinition = coreReader
            .TypeDefinitions
            .Select((handle TypeDefinitionHandle) -> coreReader.GetTypeDefinition(handle))
            .Single(
            (definition TypeDefinition) ->
            coreReader.GetString(definition.Namespace) == "System.Runtime.CompilerServices" && coreReader.GetString(
                definition.Name
            ) == "RuntimeHelpers"
        )
        // Keep the real span/core identities, but relocate only the helper name in this metadata-only target.
        let offset = corePe.PEHeaders.MetadataStartOffset + coreReader.GetHeapMetadataOffset(HeapIndex.String) +
            MetadataTokens.GetHeapOffset(helperDefinition.Name)
        let renamed = Encoding.UTF8.GetBytes("UnusedHelpers_")
        Array.Copy(renamed, 0, image, offset, renamed.Length)
        let core = Path.Combine(fixture.Directory, Path.GetFileName(typeof(object).Assembly.Location))
        File.WriteAllBytes(core, image)
        const source = "package Utf8SplitTarget\nfunc Count() int32 -> u8\"A\".Length"
        let assembly = fixture.Compile(source, "Utf8SplitTarget", false, "/r:" + core, "/r:" + helper)
        using let stream = File.OpenRead(assembly)
        using let pe = PEReader(stream)
        let reader = pe.GetMetadataReader()
        let createSpan = reader
            .MemberReferences
            .Select((handle MemberReferenceHandle) -> reader.GetMemberReference(handle))
            .Single((member MemberReference) -> reader.GetString(member.Name) == "CreateSpan")
        Assert.Equal(HandleKind.TypeReference, createSpan.Parent.Kind)
        let owner = reader.GetTypeReference(
            MetadataTokens.TypeReferenceHandle(MetadataTokens.GetRowNumber(createSpan.Parent))
        )
        Assert.Equal("RuntimeHelpers", reader.GetString(owner.Name))
        Assert.Equal(HandleKind.AssemblyReference, owner.ResolutionScope.Kind)
        let ownerAssembly = reader.GetAssemblyReference(
            MetadataTokens.AssemblyReferenceHandle(MetadataTokens.GetRowNumber(owner.ResolutionScope))
        )
        Assert.Equal("SplitUtf8Helpers", reader.GetString(ownerAssembly.Name))
        let (code, output) = fixture.TryCompile(source, "Utf8MissingHelper", false, "/r:" + core)
        Assert.NotEqual(0, code)
        let diagnostic = Assert.Single(
            output.Split('\n').Where((line string) -> line.Contains(": error ", StringComparison.Ordinal))
        )
        Assert.Contains("Utf8MissingHelper.gs(2,23,2,28): error GS0632:", diagnostic, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "Utf8MissingHelper.dll")))
    }

    @Fact
    func Issue5383_Utf8LiteralResolutionIsCachedPerResolverAndPreservesMissingMemberDiagnostics() {
        using let resolver = GSharp
            .Core
            .CodeAnalysis
            .Symbols
            .ReferenceResolver
            .WithReferences([]string{typeof(object).Assembly.Location})
        Assert.Equal(0, resolver.Utf8LiteralResolutionCount)
        let tree = GSharp.Core.CodeAnalysis.Syntax.SyntaxTree.Parse(`package P
func A() int32 -> u8"alpha".Length + u8"beta".Length + u8"gamma".Length
func B() int32 -> u8"delta".Length + u8"epsilon".Length`)
        let compilation = GSharp.Core.CodeAnalysis.Compilation.Compilation(resolver, tree)
        Assert.Empty(compilation.BoundProgram.Diagnostics)
        Assert.Equal(1, resolver.Utf8LiteralResolutionCount)
    }

    @Fact
    func Issue5384_AnalyzeProgramBoundsDiagnosticSnapshotWorkAcrossManyRoots() {
        let builder = StringBuilder("package P\nimport System.Threading.Tasks\n")
        for var i = 0; i < 40; i++ {
            builder.Append("func Bad").Append(i).Append("() int32 -> missing").Append(i).Append("\n")
            builder.Append("async func Ok").Append(i).Append("() Task[int32] {\n")
            builder.Append("    let s = u8\"abc\"\n    let n = s.Length\n    await Task.Yield()\n    return n\n}\n")
        }
        let tree = GSharp.Core.CodeAnalysis.Syntax.SyntaxTree.Parse(builder.ToString())
        let compilation = GSharp.Core.CodeAnalysis.Compilation.Compilation(tree)
        let errors = compilation.BoundProgram.Diagnostics.ToArray()
        Assert.Equal(40, errors.Length)
        Assert.Equal(
            0,
            GSharp.Core.CodeAnalysis.Binding.RefStructAsyncLivenessAnalyzer.LastAnalyzedProgramSuppressionIndexedCount
        )
    }

    @Theory
    @InlineData("u8\"\"\"A\"\"\"")
    @InlineData("u8\"\"\"\nA\n\"\"\"")
    func UnsupportedMultilineFormReportsOnlyTheOriginalDriverDiagnostic(literal string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(
            "package Utf8MultilineRecovery\nfunc Main() {\n    let value = " + literal + "\n    let next = 1\n}",
            "Utf8MultilineRecovery",
            true
        )
        Assert.NotEqual(0, code)
        let diagnostic = Assert.Single(
            output.Split('\n').Where((line string) -> line.Contains(": error ", StringComparison.Ordinal))
        )
        Assert.Contains(".gs(3,17,3,22): error GS0632:", diagnostic, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "Utf8MultilineRecovery.dll")))
    }

    @Theory
    @InlineData(1)
    @InlineData(2)
    func MixedInferredAndExplicitAwaitsPreserveExactTemporaryDiagnosticCounts(count int32) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let parameters = string.Join(
            ", ",
            Enumerable.Range(0, count).Select((index int32) -> "value" + index.ToString() + " readonly span[byte]")
        )
        let operands = string.Join(", ", Enumerable.Repeat("ReadOnlySpan[byte]([]byte{65})", count))
        let source = `package Utf8MixedSuspensions
import System
import System.Threading.Tasks
func Take(ch chan[int32]) int32 -> <-ch
func Consume(PARAMETERS, extra int32) int32 -> value0.Length + extra
async func Read(ch chan[int32], pending Task[int32]) int32 {
    let received = Take(ch)
    return Consume(OPERANDS, await pending)
}
`.Replace("PARAMETERS", parameters).Replace("OPERANDS", operands)
        let (code, output) = fixture.TryCompile(source, "Utf8MixedSuspensions", false)
        Assert.NotEqual(0, code)
        let diagnostics = output
            .Split('\n')
            .Where((line string) -> line.Contains("GS0219", StringComparison.Ordinal))
            .ToArray()
        Assert.NotEmpty(diagnostics)
        Assert.Equal(count, diagnostics.Length)
        Assert.All(diagnostics, (diagnostic string) -> Assert.Contains("(8,", diagnostic, StringComparison.Ordinal))
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "Utf8MixedSuspensions.dll")))
    }

    @Theory
    @InlineData("LAMBDA", false)
    @InlineData("LAMBDA", true)
    @InlineData("class Holder { var Saved int32 = { LAMBDA\n0 } }", true)
    @InlineData("class Holder { shared { var Saved int32 = { LAMBDA\n0 } } }", true)
    @InlineData("class Holder { shared { init { LAMBDA } } }", true)
    @InlineData("open class Base(Value int32) {}\nclass Holder() : Base({ LAMBDA\n0 }) {}", true)
    @InlineData("open class Base(Value int32) {}\nclass Holder : Base { init() : base({ LAMBDA\n0 }) {} }", true)
    func AsyncLambdaLivenessCoversProgramAndInitializerRoots(declaration string, inferred bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let lambda = `let read = async func(ch chan[int32]) int32 {
    return Consume(u8"AB".Slice(0, 1), RECEIVE)
}`.Replace(
            "RECEIVE",
            if inferred {
                "Take(ch)"
            } else {
                "<-ch"
            }
        )
        let source = `package Utf8InitializerRoots
import System
func Take(ch chan[int32]) int32 -> <-ch
func Consume(value readonly span[byte], extra int32) int32 -> value.Length + extra
DECLARATION
`.Replace("DECLARATION", declaration.Replace("LAMBDA", lambda))
        let expectedLine = source.Substring(0, source.IndexOf("return Consume", StringComparison.Ordinal)).Count(
            (character char) -> character == '\n'
        ) +
            1
        let (code, output) = fixture.TryCompile(source, "Utf8InitializerRoots", executable: true)
        Assert.NotEqual(0, code)
        let diagnostic = Assert.Single(
            output.Split('\n').Where((line string) -> line.Contains("GS0219", StringComparison.Ordinal))
        )
        Assert.Contains("(" + expectedLine.ToString() + ",", diagnostic, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "Utf8InitializerRoots.dll")))
    }

    @Theory
    @InlineData("u8\"AB\".Slice(0, 1)", false)
    @InlineData("ReadOnlySpan[byte]([]byte{65})", false)
    @InlineData("u8\"AB\".Slice(0, 1)", true)
    func InferredCallSuspensionChecksAlreadyAsyncBodies(expression string, lambda bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let body = if lambda {
            `func Create() {
    let read = async func(ch chan[int32]) int32 {
        return Consume(EXPRESSION, Take(ch))
    }
}`
        } else {
            `async func Read(ch chan[int32]) int32 {
    return Consume(EXPRESSION, Take(ch))
}
func Main() {
    let channel = chan[int32]()
    let pending = Read(channel)
    channel <- 1
    Console.WriteLine(pending.Result)
}`
        }
        let (code, output) = fixture.TryCompile(`package Utf8InferredCall
import System
func Take(ch chan[int32]) int32 -> <-ch
func Consume(value readonly span[byte], extra int32) int32 -> value.Length * 100 + extra
BODY
`.Replace("BODY", body).Replace("EXPRESSION", expression), "Utf8InferredCall", false)
        Assert.NotEqual(0, code)
        let diagnostic = Assert.Single(
            output.Split('\n').Where((line string) -> line.Contains("GS0219", StringComparison.Ordinal))
        )
        Assert.Contains(
            if lambda {
                "(7,"
            } else {
                "(6,"
            },
            diagnostic,
            StringComparison.Ordinal
        )
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "Utf8InferredCall.dll")))
    }

    @Fact
    func InferredCallAnalysisDoesNotDuplicateExistingSuspensionDiagnostics() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`package Utf8InferredDuplicate
func Take(ch chan[int32]) int32 -> <-ch
func Consume(value readonly span[byte], extra int32) int32 -> value.Length + extra
async func Read(ch chan[int32]) int32 {
    let value = u8"A"
    let received = <-ch
    return Consume(value, received) + Take(ch)
}
`, "Utf8InferredDuplicate", false)
        Assert.NotEqual(0, code)
        let diagnostic = Assert.Single(
            output.Split('\n').Where((line string) -> line.Contains("GS0219", StringComparison.Ordinal))
        )
        Assert.Contains("(5,", diagnostic, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "Utf8InferredDuplicate.dll")))
    }

    @Fact
    func InferredCallsPreserveSafeLiteralAndPostSuspensionConstructionOnEmptyChannels() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package Utf8InferredSafe
import System
func Take(ch chan[int32]) int32 -> <-ch
func Consume(value readonly span[byte], extra int32) int32 -> int32(value[0]) + extra
func ConsumeAfter(extra int32, value readonly span[byte]) int32 -> value.Length * 100 + extra
async func Literal(ch chan[int32]) int32 -> Consume(u8"A", Take(ch))
async func After(ch chan[int32]) int32 -> ConsumeAfter(Take(ch), u8"AB".Slice(0, 1))
func Main() {
    let first = chan[int32]()
    let literal = Literal(first)
    Console.WriteLine(literal.IsCompleted)
    first <- 1
    Console.WriteLine(literal.Result)
    let second = chan[int32]()
    let after = After(second)
    Console.WriteLine(after.IsCompleted)
    second <- 1
    Console.WriteLine(after.Result)
}`, "Utf8InferredSafe", true)
        IlVerifier.Verify(assembly)
        Assert.Equal("False\n66\nFalse\n101\n", fixture.Run(assembly))
    }

    @Theory
    @InlineData(`return Consume(u8"AB".Slice(0, 1), <-ch)`, "GS0219")
    @InlineData(`return Consume(ReadOnlySpan[byte]([]byte{65}), <-ch)`, "GS0219")
    @InlineData(`let value = u8"A"
return Consume(value, <-ch)`, "GS0219")
    @InlineData(`let ref readonly value = u8"A"[0]
let received = <-ch
return int32(value) + received`, "GS0258")
    func ImplicitChannelSuspensionChecksSourceLocalsAndOperandTemporaries(body string, diagnostic string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`package Utf8ChannelTemporary
import System
func Consume(value readonly span[byte], extra int32) int32 -> value.Length + extra
async func Read(ch chan[int32]) int32 {
BODY
}
`.Replace("BODY", body), "Utf8ChannelTemporary", false)
        Assert.NotEqual(0, code)
        Assert.Contains(diagnostic, output, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "Utf8ChannelTemporary.dll")))
    }

    @Fact
    func AsyncLambdaChannelSuspensionCannotLoseSpanOperands() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`package Utf8ChannelLambda
func Consume(value readonly span[byte], extra int32) int32 -> value.Length + extra
func Create() {
    let read = async func(ch chan[int32]) int32 {
        return Consume(u8"AB".Slice(0, 1), <-ch)
    }
}
`, "Utf8ChannelLambda", false)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0219", output, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
    }

    @Fact
    func ImplicitChannelSuspensionPreservesPureLiteralsAndAfterAwaitConstruction() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package Utf8ChannelSafe
import System
func Consume(value readonly span[byte], extra int32) int32 -> int32(value[0]) + extra
func ConsumeAfter(extra int32, value readonly span[byte]) int32 -> value.Length * 100 + extra
async func Literal(ch chan[int32]) int32 -> Consume(u8"A" + u8"", <-ch)
async func After(ch chan[int32]) int32 -> ConsumeAfter(<-ch, u8"AB".Slice(0, 1))
func Main() {
    let first = chan[int32]()
    let literal = Literal(first)
    first <- 1
    Console.WriteLine(literal.Result)
    let second = chan[int32]()
    let after = After(second)
    second <- 1
    Console.WriteLine(after.Result)
}`, "Utf8ChannelSafe", true)
        IlVerifier.Verify(assembly)
        Assert.Equal("66\n101\n", fixture.Run(assembly))
    }

    @Theory
    @InlineData("u8\"AB\".Slice(0, 1)")
    @InlineData("View()")
    @InlineData("ReadOnlySpan[byte]([]byte{65})")
    @InlineData("(if true { u8\"A\" } else { u8\"B\" })")
    func RefLikeOperandTemporariesCannotDisappearAcrossAwait(expression string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`package Utf8Temporary
import System
import System.Threading.Tasks
func View() readonly span[byte] -> u8"A"
func Consume(value readonly span[byte], extra int32) int32 -> value.Length + extra
async func Read(pending Task[int32]) Task[int32] -> Consume(EXPRESSION, await pending)
`.Replace("EXPRESSION", expression), "Utf8Temporary", false)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0219", output, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "Utf8Temporary.dll")))
    }

    @Fact
    func DerivedSpanReceiverTemporariesCannotDisappearAcrossAwait() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(`package Utf8TemporaryReceiver
import System.Threading.Tasks
async func Read(pending Task[int32]) Task[int32] -> u8"AB".Slice(0, 1).Slice(await pending, 0).Length
`, "Utf8TemporaryReceiver", false)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0219", output, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
    }

    @Fact
    func AwaitedConditionalsAndArgumentsOnlyDeferStaticLiteralValues() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package Utf8Spill
import System
import System.Threading.Tasks
func Consume(value readonly span[byte], extra int32) int32 -> int32(value[0]) + extra
func ConsumeAfter(extra int32, value readonly span[byte]) int32 -> value.Length * 100 + extra
async func Read(pending Task[bool]) Task[string] {
    let value = (await pending) ? u8"Aé" : u8"B\0"
    return Convert.ToHexString(value)
}
async func Argument(pending Task[int32]) Task[int32] -> Consume(u8"A" + u8"", await pending)
async func Receiver(pending Task[int32]) Task[int32] -> int32(u8"AB".Slice(await pending, 1)[0])
async func After(pending Task[int32]) Task[int32] -> ConsumeAfter(await pending, u8"AB".Slice(0, 1))
func Main() {
    let trueGate = TaskCompletionSource[bool]()
    let whenTrue = Read(trueGate.Task)
    trueGate.SetResult(true)
    Console.WriteLine(whenTrue.Result)
    let falseGate = TaskCompletionSource[bool]()
    let whenFalse = Read(falseGate.Task)
    falseGate.SetResult(false)
    Console.WriteLine(whenFalse.Result)
    let argumentGate = TaskCompletionSource[int32]()
    let argument = Argument(argumentGate.Task)
    argumentGate.SetResult(1)
    Console.WriteLine(argument.Result)
    let receiverGate = TaskCompletionSource[int32]()
    let receiver = Receiver(receiverGate.Task)
    receiverGate.SetResult(1)
    Console.WriteLine(receiver.Result)
    let afterGate = TaskCompletionSource[int32]()
    let after = After(afterGate.Task)
    afterGate.SetResult(1)
    Console.WriteLine(after.Result)
}`, "Utf8Spill", true)
        IlVerifier.Verify(assembly)
        Assert.Equal("41C3A9\n4200\n66\n66\n101\n", fixture.Run(assembly))
    }

    @Fact
    func StaticLiteralElementsCanEscapeAsReadonlyReferences() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package Utf8Element
import System
func First() ref readonly byte { return ref u8"A"[0] }
func Last() ref readonly byte { return ref (u8"A" + u8"B")[1] }
func Main() {
    let ref readonly saved = First()
    GC.Collect()
    GC.WaitForPendingFinalizers()
    Console.WriteLine(int32(saved))
    Console.WriteLine(int32(Last()))
}`, "Utf8Element", true)
        IlVerifier.Verify(assembly)
        Assert.Equal("65\n66\n", fixture.Run(assembly))
    }

    @Fact
    func CallerSafeReferentPropagationPreservesIdentityLifetimeOnceEvaluationAndZeroAllocation() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package Utf8CallerSafePropagation
import System
import System.Diagnostics
import System.Runtime.CompilerServices

ref struct Wrapper {
    var Data readonly span[byte]
    var Tag int32
    prop Label int32 { get; set; }

    @Conditional("ABSENT")
    func ElidedMutate() {
        this.Data = default(readonly span[byte])
    }
}

struct Holder {
    prop ViaProp ref readonly byte {
        get {
            let value = u8"AB".Slice(1, 1)
            return ref value[0]
        }
    }
    prop ViaArrowProp ref readonly byte -> u8"AB".Slice(1, 1)[0]
}

@MethodImpl(MethodImplOptions.NoInlining)
func ViaLocal() ref readonly byte {
    let value = u8"A"
    return ref value[0]
}

@MethodImpl(MethodImplOptions.NoInlining)
func ViaSlice() ref readonly byte {
    return ref u8"AB".Slice(1, 1)[0]
}

func ViaChained() ref readonly byte {
    let value = u8"ABCD"
    let sub = value.Slice(1, 2)
    return ref sub.Slice(1)[0]
}

func ViaRange() ref readonly byte {
    return ref u8"ABCD"[1..3][1]
}

func ViaFromEnd() ref readonly byte {
    let value = u8"XYZ"
    return ref value[^1]
}

func ViaRefLocalSpan() ref readonly byte {
    let value = u8"AB"
    let ref readonly alias = value
    return ref alias[1]
}

func ViaConditional(flag bool) ref readonly byte {
    let left = u8"A"
    let right = u8"BC".Slice(1, 1)
    return ref (if flag { left } else { right })[0]
}

func ViaSwitch(kind int32) ref readonly byte {
    let value = switch kind {
        case 0: u8"A"
        default: u8"DE".Slice(1, 1)
    }
    return ref value[0]
}

func ViaVarReassignedSafe(flag bool) ref readonly byte {
    var value = u8"A"
    if flag {
        value = u8"BC".Slice(1, 1)
    }
    return ref value[0]
}

func ViaLoopSlice() ref readonly byte {
    var value = u8"ABCD"
    for var i = 0; i < 2; i++ {
        value = value.Slice(1)
    }
    return ref value[0]
}

func ViaCast() ref readonly byte {
    let value = cast[readonly span[byte]](u8"A")
    return ref value[0]
}

func Forward(value readonly span[byte]) ref readonly byte { return ref value[0] }
func FromParam(value readonly span[byte]) ref readonly byte { return ref value.Slice(1, 1)[0] }
func ViaForward() ref readonly byte {
    let value = u8"AB".Slice(1, 1)
    return ref Forward(value)
}

func ViaLocalFunc() byte {
    let inner = func() ref readonly byte {
        let value = u8"AB".Slice(1, 1)
        return ref value[0]
    }
    return inner()
}

func ViaWrapper() ref readonly byte {
    let wrapped = Wrapper{Data: u8"AB".Slice(1, 1), Tag: 1, Label: 2}
    return ref wrapped.Data[0]
}

func ViaElidedConditionalCall() ref readonly byte {
    let wrapped = Wrapper{Data: u8"AB".Slice(1, 1), Tag: 1, Label: 2}
    wrapped.ElidedMutate()
    return ref wrapped.Data[0]
}

func ViaPropertyPatternEmptyAndFields() ref readonly byte {
    let wrapped = Wrapper{Data: u8"AB".Slice(1, 1), Tag: 1, Label: 2}
    let ok = wrapped is {} && wrapped is { Tag: 1, Label: 2 }
    if !ok {
        return ref u8"Z"[0]
    }
    return ref wrapped.Data[0]
}

ref struct GuardedHolder {
    var Data readonly span[byte]
    func Replace(other readonly span[byte]) {
        this.Data = other
    }
}

func ReadInSpan(in value readonly span[byte]) int32 -> value.Length

func ViaConditionalIn(flag bool) ref readonly byte {
    let left = u8"A"
    let right = u8"B"
    let _ = ReadInSpan(in flag ? left : right)
    return ref left[0]
}

func ViaDefensivelyCopiedAlias() ref readonly byte {
    let holder = GuardedHolder{Data: u8"A"}
    let ref readonly ro = holder
    ro.Replace(u8"Z")
    return ref holder.Data[0]
}

ref struct HeapBackedHolder {
    var Values []byte
    func Touch() { }
    func At(index int32) ref readonly byte { return ref Values[index] }
}

func ViaHeapBackedParamAfterCall(holder HeapBackedHolder) ref readonly byte {
    holder.Touch()
    return ref holder.At(0)
}

func NextOffset(ref calls int32) int32 {
    calls++
    return 1
}

func ViaOnceEval(ref calls int32) ref readonly byte {
    return ref u8"ABC".Slice(NextOffset(ref calls), 1)[0]
}

@MethodImpl(MethodImplOptions.NoInlining)
func AllocateControl() []byte -> []byte{65, 66}

func Main() {
    let ref readonly a = ViaLocal()
    let ref readonly b = ViaSlice()
    let ref readonly c = ViaChained()
    let ref readonly d = ViaRange()
    let ref readonly z = ViaFromEnd()
    let ref readonly r2 = ViaRefLocalSpan()
    GC.Collect()
    GC.WaitForPendingFinalizers()
    GC.Collect()
    Console.WriteLine(int32(a))
    Console.WriteLine(int32(b))
    Console.WriteLine(int32(c))
    Console.WriteLine(int32(d))
    Console.WriteLine(int32(z))
    Console.WriteLine(int32(r2))
    Console.WriteLine(int32(ViaConditional(true)))
    Console.WriteLine(int32(ViaConditional(false)))
    Console.WriteLine(int32(ViaSwitch(0)))
    Console.WriteLine(int32(ViaSwitch(1)))
    Console.WriteLine(int32(ViaVarReassignedSafe(false)))
    Console.WriteLine(int32(ViaVarReassignedSafe(true)))
    Console.WriteLine(int32(ViaLoopSlice()))
    Console.WriteLine(int32(ViaCast()))
    Console.WriteLine(int32(ViaForward()))
    Console.WriteLine(int32(FromParam(u8"AB")))
    let holder = Holder{}
    Console.WriteLine(int32(holder.ViaArrowProp))
    Console.WriteLine(int32(holder.ViaProp))
    Console.WriteLine(int32(ViaLocalFunc()))
    Console.WriteLine(int32(ViaWrapper()))
    Console.WriteLine(int32(ViaElidedConditionalCall()))
    Console.WriteLine(int32(ViaPropertyPatternEmptyAndFields()))
    Console.WriteLine(int32(ViaConditionalIn(true)))
    Console.WriteLine(int32(ViaConditionalIn(false)))
    Console.WriteLine(int32(ViaDefensivelyCopiedAlias()))
    Console.WriteLine(int32(ViaHeapBackedParamAfterCall(HeapBackedHolder{Values: []byte{68}})))
    var calls = 0
    let ref readonly once = ViaOnceEval(ref calls)
    Console.WriteLine(int32(once))
    Console.WriteLine(calls)
    Console.WriteLine(Unsafe.AreSame(u8"A"[0], a))
    Console.WriteLine(Unsafe.AreSame(u8"AB"[1], b))
    Console.WriteLine(Unsafe.ByteOffset(u8"AB"[0], b) == nint(1))
    var checksum = 0
    for var i = 0; i < 10_000; i++ {
        checksum += int32(ViaLocal()) + int32(ViaSlice()) + int32(AllocateControl()[0])
    }
    let before = GC.GetAllocatedBytesForCurrentThread()
    for var i = 0; i < 50_000; i++ {
        checksum += int32(ViaLocal()) + int32(ViaSlice())
    }
    let literalBytes = GC.GetAllocatedBytesForCurrentThread() - before
    let controlBefore = GC.GetAllocatedBytesForCurrentThread()
    for var i = 0; i < 50_000; i++ {
        checksum += int32(AllocateControl()[0])
    }
    let controlBytes = GC.GetAllocatedBytesForCurrentThread() - controlBefore
    Console.WriteLine(literalBytes)
    Console.WriteLine(controlBytes > 0)
    Console.WriteLine(checksum > 0)
}`, "Utf8CallerSafePropagation", true)
        IlVerifier.Verify(assembly)
        Assert.Equal(
            "65\n66\n67\n67\n90\n66\n65\n67\n65\n69\n65\n67\n67\n65\n66\n66\n66\n66\n66\n66\n66\n66\n65\n65\n65\n68\n66\n1\nTrue\nTrue\nTrue\n0\nTrue\nTrue\n",
            fixture.Run(assembly)
        )
    }

    @Fact
    func CallerSafeReferentPropagationThroughSpanHelperAndRefLocalPreservesRuntimeIdentity() {
        // Separated from the strict-ILVerify witness above because returning a byref local
        // (`ldloc; ret`) triggers a known upstream ILVerify 10.0.8 ReturnPtrToStack false
        // positive (dotnet/runtime#129030, ADR-0181). Verified native by-value `ref struct`
        // helpers/constructors are covered in NativeVerifiedByValueRefStructHelpersPropagateCallerSafeOrigins;
        // imported RefSafetyRules(11) helpers are covered in ImportedCallsAllowVerifiedCallerSafeOrigins.
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package Utf8CallerSafeRuntimeOnly
import System
import System.Runtime.CompilerServices

func ViaRefLocalElement() ref readonly byte {
    let value = u8"AB"
    let ref readonly element = value.Slice(1, 1)[0]
    return ref element
}

func ViaDominatedRefLocal(flag bool) ref readonly byte {
    if flag {
        return ref u8"A"[0]
    }
    let ref readonly element = u8"AB".Slice(1, 1)[0]
    return ref element
}

func Main() {
    let ref readonly fromRefLocal = ViaRefLocalElement()
    let ref readonly fromDominatedTrue = ViaDominatedRefLocal(true)
    let ref readonly fromDominatedFalse = ViaDominatedRefLocal(false)
    GC.Collect()
    GC.WaitForPendingFinalizers()
    GC.Collect()
    Console.WriteLine(int32(fromRefLocal))
    Console.WriteLine(int32(fromDominatedTrue))
    Console.WriteLine(int32(fromDominatedFalse))
    Console.WriteLine(Unsafe.AreSame(u8"AB"[1], fromRefLocal))
    Console.WriteLine(Unsafe.AreSame(u8"AB"[1], fromDominatedFalse))
}`, "Utf8CallerSafeRuntimeOnly", true)
        Assert.Equal("66\n65\n66\nTrue\nTrue\n", fixture.Run(assembly))
    }

    @Fact
    func NativeVerifiedRefStructConstructorsAndLiteralsVerifyStrictlyAndPreserveIdentity() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package Utf8NativeStrictCtors
import System
import System.Runtime.CompilerServices

ref struct ExplicitBox {
    var Data readonly span[byte]

    init(data readonly span[byte]) {
        this.Data = data
    }

    init(data readonly span[byte], scoped ignored readonly span[byte]) {
        let _ = ignored.Length
        this.Data = data
    }
}

ref struct PrimaryBox(Data readonly span[byte]) { }

ref struct CustomSetterBox {
    var Data readonly span[byte]
    prop Tag int32 {
        set { let _ = value }
    }
}

func ViaExplicitCtor() ref readonly byte {
    let box = ExplicitBox(u8"PQ")
    return ref box.Data[0]
}

func ViaExplicitCtorWithScopedParam(scoped ignored readonly span[byte]) ref readonly byte {
    let box = ExplicitBox(u8"QR", ignored)
    return ref box.Data[1]
}

func ViaPrimaryCtor() ref readonly byte {
    let box = PrimaryBox(u8"RS")
    return ref box.Data[0]
}

func ViaPrimaryLiteral() ref readonly byte {
    let box = PrimaryBox{Data: u8"ST"}
    return ref box.Data[1]
}

func ViaCustomSetterLiteral() ref readonly byte {
    let box = CustomSetterBox{Data: u8"XY", Tag: 7}
    return ref box.Data[0]
}

func Main() {
    let ref readonly a = ViaExplicitCtor()
    let ref readonly b = ViaExplicitCtorWithScopedParam(u8"Z")
    let ref readonly c = ViaPrimaryCtor()
    let ref readonly d = ViaPrimaryLiteral()
    let ref readonly e = ViaCustomSetterLiteral()
    GC.Collect()
    GC.WaitForPendingFinalizers()
    GC.Collect()
    Console.WriteLine("${int32(a)}:${int32(b)}:${int32(c)}:${int32(d)}:${int32(e)}")
    Console.WriteLine(Unsafe.AreSame(u8"PQ"[0], a))
    Console.WriteLine(Unsafe.AreSame(u8"QR"[1], b))
    Console.WriteLine(Unsafe.AreSame(u8"RS"[0], c))
    Console.WriteLine(Unsafe.AreSame(u8"ST"[1], d))
    Console.WriteLine(Unsafe.AreSame(u8"XY"[0], e))
}`, "Utf8NativeStrictCtors", true)
        IlVerifier.Verify(assembly)
        Assert.Equal("80:82:82:84:88\nTrue\nTrue\nTrue\nTrue\nTrue\n", fixture.Run(assembly))
    }

    @Fact
    func NativeVerifiedByValueRefStructHelpersPropagateCallerSafeOrigins() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package Utf8NativeVerifiedHelpers
import System
import System.Runtime.CompilerServices

ref struct SpanBox {
    var Data readonly span[byte]

    init(data readonly span[byte]) {
        this.Data = data
    }

    init(data readonly span[byte], scoped ignored readonly span[byte]) {
        let _ = ignored.Length
        this.Data = data
    }

    prop TailView readonly span[byte] {
        get -> this.Data.Slice(1)
    }

    prop this[offset int32] readonly span[byte] {
        get -> this.Data.Slice(offset)
    }

    prop this[scoped ignored readonly span[byte], offset int32] readonly span[byte] {
        get {
            let _ = ignored.Length
            return this.Data.Slice(offset)
        }
    }

    func SliceAt(offset int32, scoped ignored readonly span[byte]) readonly span[byte] {
        let _ = ignored.Length
        return this.Data.Slice(offset)
    }

    shared {
        func operator implicit(data readonly span[byte]) SpanBox -> SpanBox(data)
        func operator explicit(box SpanBox) readonly span[byte] -> box.Data
        func operator +(left SpanBox, right SpanBox) SpanBox -> SpanBox(right.Data)
    }
}

func (value SpanBox) operator -() SpanBox -> SpanBox(value.Data.Slice(1))

ref struct PrimaryBox(Data readonly span[byte]) { }

ref struct AutoPropBox {
    prop Data readonly span[byte] { get; set; }
}

ref struct CustomSetterBox {
    var Data readonly span[byte]
    prop Tag int32 {
        set { let _ = value }
    }
}

class SealedHelper {
    func SliceTail(data readonly span[byte]) readonly span[byte] -> data.Slice(1)

    prop this[data readonly span[byte], offset int32] readonly span[byte] {
        get -> data.Slice(offset)
    }
}

func (h SealedHelper) PickWithReceiverClause(
    safe readonly span[byte],
    scoped ignored readonly span[byte]
) readonly span[byte] {
    let _ = h
    let _ = ignored.Length
    return safe
}

open class BaseHelper {
    func NonVirtualTail(data readonly span[byte]) readonly span[byte] -> data.Slice(1)
    open func VirtualTail(data readonly span[byte]) readonly span[byte] -> data.Slice(1)
}

class DerivedHelper : BaseHelper {
    override func VirtualTail(data readonly span[byte]) readonly span[byte] -> data.Slice(1)

    func CallBase(data readonly span[byte]) ref readonly byte {
        return ref base.VirtualTail(data)[0]
    }
}

interface IBaseSpanHelper {
    func Helper(safe readonly span[byte], scoped ignored readonly span[byte]) readonly span[byte] {
        let _ = ignored.Length
        return safe.Slice(1)
    }
}

struct StructBaseInterfaceCaller : IBaseSpanHelper {
    func CallBaseInterface(scoped ignored readonly span[byte]) ref readonly byte {
        return ref base[IBaseSpanHelper].Helper(u8"CD", ignored)[0]
    }
}

func SliceTail(s readonly span[byte]) readonly span[byte] -> s.Slice(1)

func PickWithScopedArgs(
    safe readonly span[byte],
    scoped ignored readonly span[byte],
    scoped in localByte byte
) readonly span[byte] {
    let _ = ignored.Length
    let _ = localByte
    return safe
}

func PickScopedIn(safe readonly span[byte], scoped in other readonly span[byte]) readonly span[byte] {
    let _ = other.Length
    return safe
}

func Wrap(s readonly span[byte]) SpanBox -> SpanBox(s)
func Unwrap(box SpanBox) readonly span[byte] -> box.Data

func ViaStaticHelper() ref readonly byte {
    return ref SliceTail(u8"AB")[0]
}

func ViaScopedParams(scoped ignored readonly span[byte]) ref readonly byte {
    var localByte byte = 65
    return ref PickWithScopedArgs(u8"CD", ignored, in localByte)[0]
}

func ViaScopedInLiteral() ref readonly byte {
    let local = u8"EF"
    return ref PickScopedIn(u8"EF", in local)[0]
}

func ViaChainedHelpers() ref readonly byte {
    return ref Unwrap(Wrap(SliceTail(u8"FGHI")))[0]
}

func ViaLocalFunction() ref readonly byte {
    let sliceLocal[T] = func(s readonly span[T]) readonly span[T] {
        return s.Slice(1)
    }
    return ref sliceLocal[byte](u8"HI")[0]
}

func ViaSealedClassHelper(helper SealedHelper) ref readonly byte {
    return ref helper.SliceTail(u8"IJ")[0]
}

func ViaSealedClassIndexer(helper SealedHelper) ref readonly byte {
    return ref helper[u8"KL", 1][0]
}

func ViaReceiverClauseMethod(helper SealedHelper, scoped ignored readonly span[byte]) ref readonly byte {
    return ref helper.PickWithReceiverClause(u8"MN", ignored)[0]
}

func ViaOpenClassNonVirtual(helper BaseHelper) ref readonly byte {
    return ref helper.NonVirtualTail(u8"NO")[0]
}

func ViaDerivedSealedOverride(helper DerivedHelper) ref readonly byte {
    return ref helper.VirtualTail(u8"OP")[0]
}

func ViaExplicitCtor() ref readonly byte {
    let box = SpanBox(u8"PQ")
    return ref box.Data[0]
}

func ViaExplicitCtorWithScopedArg(scoped ignored readonly span[byte]) ref readonly byte {
    let box = SpanBox(u8"QR", ignored)
    return ref box.Data[0]
}

func ViaPrimaryCtor() ref readonly byte {
    let box = PrimaryBox(u8"RS")
    return ref box.Data[0]
}

func ViaPrimaryLiteral() ref readonly byte {
    let box = PrimaryBox{Data: u8"ST"}
    return ref box.Data[0]
}

func ViaAutoProp() ref readonly byte {
    let box = AutoPropBox{Data: u8"TU"}
    return ref box.Data[0]
}

func ViaComputedPropTemp() ref readonly byte {
    return ref SpanBox(u8"UV").TailView[0]
}

func ViaComputedPropDefCopy() ref readonly byte {
    let box = SpanBox(u8"VW")
    let ref readonly ro = box
    return ref ro.TailView[0]
}

func ViaRefStructIndexerDefCopy() ref readonly byte {
    let box = SpanBox(u8"WX")
    let ref readonly ro = box
    return ref ro[1][0]
}

func ViaRefStructScopedIndexerDefCopy(scoped ignored readonly span[byte]) ref readonly byte {
    let box = SpanBox(u8"WX")
    let ref readonly ro = box
    return ref ro[ignored, 1][0]
}

func ViaRefStructMethodDefCopy(scoped ignored readonly span[byte]) ref readonly byte {
    let box = SpanBox(u8"WX")
    let ref readonly ro = box
    return ref ro.SliceAt(1, ignored)[0]
}

func ViaCustomSetterLiteral() ref readonly byte {
    let box = CustomSetterBox{Data: u8"XY", Tag: 7}
    return ref box.Data[0]
}

func ViaConversions() ref readonly byte {
    let box SpanBox = u8"YZ"
    let spanView = cast[readonly span[byte]](box)
    return ref spanView[1]
}

func ViaOperators() ref readonly byte {
    let combined = -(SpanBox(u8"AA") + SpanBox(u8"AB"))
    return ref combined.Data[0]
}

func ViaLoopHelper() ref readonly byte {
    var value = u8"ABCD"
    for var i = 0; i < 2; i++ {
        value = SliceTail(value)
    }
    return ref value[0]
}

func Main() {
    let sealedHelper = SealedHelper()
    let derivedHelper = DerivedHelper()
    let structBaseCaller = StructBaseInterfaceCaller{}
    let ref readonly rStatic = ViaStaticHelper()
    let ref readonly rScoped = ViaScopedParams(u8"Z")
    let ref readonly rScopedIn = ViaScopedInLiteral()
    let ref readonly rChained = ViaChainedHelpers()
    let ref readonly rLocalFn = ViaLocalFunction()
    let ref readonly rSealed = ViaSealedClassHelper(sealedHelper)
    let ref readonly rIndexer = ViaSealedClassIndexer(sealedHelper)
    let ref readonly rRecvClause = ViaReceiverClauseMethod(sealedHelper, u8"Z")
    let ref readonly rNonVirt = ViaOpenClassNonVirtual(derivedHelper)
    let ref readonly rOverride = ViaDerivedSealedOverride(derivedHelper)
    let ref readonly rBase = derivedHelper.CallBase(u8"PQ")
    let ref readonly rBaseIface = structBaseCaller.CallBaseInterface(u8"Z")
    let ref readonly rCtor = ViaExplicitCtor()
    let ref readonly rCtorScoped = ViaExplicitCtorWithScopedArg(u8"Z")
    let ref readonly rPrimary = ViaPrimaryCtor()
    let ref readonly rPrimaryLit = ViaPrimaryLiteral()
    let ref readonly rAutoProp = ViaAutoProp()
    let ref readonly rCompTemp = ViaComputedPropTemp()
    let ref readonly rCompDef = ViaComputedPropDefCopy()
    let ref readonly rRefIdx = ViaRefStructIndexerDefCopy()
    let ref readonly rRefScopedIdx = ViaRefStructScopedIndexerDefCopy(u8"Z")
    let ref readonly rRefMethod = ViaRefStructMethodDefCopy(u8"Z")
    let ref readonly rCustomSet = ViaCustomSetterLiteral()
    let ref readonly rConv = ViaConversions()
    let ref readonly rOp = ViaOperators()
    let ref readonly rLoop = ViaLoopHelper()
    GC.Collect()
    GC.WaitForPendingFinalizers()
    GC.Collect()
    Console.WriteLine(int32(rStatic))
    Console.WriteLine(int32(rScoped))
    Console.WriteLine(int32(rScopedIn))
    Console.WriteLine(int32(rChained))
    Console.WriteLine(int32(rLocalFn))
    Console.WriteLine(int32(rSealed))
    Console.WriteLine(int32(rIndexer))
    Console.WriteLine(int32(rRecvClause))
    Console.WriteLine(int32(rNonVirt))
    Console.WriteLine(int32(rOverride))
    Console.WriteLine(int32(rBase))
    Console.WriteLine(int32(rBaseIface))
    Console.WriteLine(int32(rCtor))
    Console.WriteLine(int32(rCtorScoped))
    Console.WriteLine(int32(rPrimary))
    Console.WriteLine(int32(rPrimaryLit))
    Console.WriteLine(int32(rAutoProp))
    Console.WriteLine(int32(rCompTemp))
    Console.WriteLine(int32(rCompDef))
    Console.WriteLine(int32(rRefIdx))
    Console.WriteLine(int32(rRefScopedIdx))
    Console.WriteLine(int32(rRefMethod))
    Console.WriteLine(int32(rCustomSet))
    Console.WriteLine(int32(rConv))
    Console.WriteLine(int32(rOp))
    Console.WriteLine(int32(rLoop))
    Console.WriteLine(Unsafe.AreSame(u8"AB"[1], rStatic))
    Console.WriteLine(Unsafe.AreSame(u8"CD"[0], rScoped))
    Console.WriteLine(Unsafe.AreSame(u8"EF"[0], rScopedIn))
    Console.WriteLine(Unsafe.AreSame(u8"FGHI"[1], rChained))
    Console.WriteLine(Unsafe.AreSame(u8"HI"[1], rLocalFn))
    Console.WriteLine(Unsafe.AreSame(u8"CD"[1], rBaseIface))
    Console.WriteLine(Unsafe.AreSame(u8"WX"[1], rRefIdx))
    Console.WriteLine(Unsafe.AreSame(u8"WX"[1], rRefScopedIdx))
    Console.WriteLine(Unsafe.AreSame(u8"WX"[1], rRefMethod))
    Console.WriteLine(Unsafe.AreSame(u8"YZ"[1], rConv))
    Console.WriteLine(Unsafe.AreSame(u8"AB"[1], rOp))
    Console.WriteLine(Unsafe.AreSame(u8"ABCD"[2], rLoop))
}`, "Utf8NativeVerifiedHelpers", true)
        // Runtime-only fixture: by-value `ref struct`-returning helpers trigger upstream
        // dotnet/runtime#129030 ReturnPtrToStack in ilverify, so we do not mask diagnostics
        // with `-g`; strict raw unsuppressed IlVerifier.Verify is enforced on the constructor
        // and literal fixture above.
        Assert.Equal(
            "66\n67\n69\n71\n73\n74\n76\n77\n79\n80\n81\n68\n80\n81\n82\n83\n84\n86\n87\n88\n88\n88\n88\n90\n66\n67\nTrue\nTrue\nTrue\nTrue\nTrue\nTrue\nTrue\nTrue\nTrue\nTrue\nTrue\nTrue\n",
            fixture.Run(assembly)
        )
    }

    @Fact
    func NativeVerifiedByValueRefStructHelpersWithStackAllocScopedArgsPreserveRuntimeIdentity() {
        // Runtime-only fixture: `stackalloc` emits unverifiable `localloc` and by-value
        // `ref struct`-returning helpers hit upstream dotnet/runtime#129030. Verifies
        // runtime identity across GC when passing stack-backed spans into verified native
        // `scoped` parameters, including both ref-struct indexer overloads and
        // `base[I].Helper(...)` on an ordinary struct.
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package Utf8NativeStackAllocScoped
import System
import System.Runtime.CompilerServices

ref struct SpanBox {
    var Data readonly span[byte]

    init(data readonly span[byte], scoped ignored readonly span[byte]) {
        let _ = ignored.Length
        this.Data = data
    }

    prop this[offset int32] readonly span[byte] {
        get -> this.Data.Slice(offset)
    }

    prop this[scoped ignored readonly span[byte], offset int32] readonly span[byte] {
        get {
            let _ = ignored.Length
            return this.Data.Slice(offset)
        }
    }

    func SliceAt(offset int32, scoped ignored readonly span[byte]) readonly span[byte] {
        let _ = ignored.Length
        return this.Data.Slice(offset)
    }
}

class SealedHelper { }

func (h SealedHelper) PickWithReceiverClause(
    safe readonly span[byte],
    scoped ignored readonly span[byte]
) readonly span[byte] {
    let _ = h
    let _ = ignored.Length
    return safe
}

interface IBaseSpanHelper {
    func Helper(safe readonly span[byte], scoped ignored readonly span[byte]) readonly span[byte] {
        let _ = ignored.Length
        return safe.Slice(1)
    }
}

struct StructBaseInterfaceCaller : IBaseSpanHelper {
    func CallBaseInterface() ref readonly byte {
        var stack span[byte] = stackalloc [2]byte
        stack[0] = 99
        return ref base[IBaseSpanHelper].Helper(u8"AB", stack)[0]
    }
}

func PickWithScopedArgs(
    safe readonly span[byte],
    scoped ignored readonly span[byte],
    scoped in localByte byte
) readonly span[byte] {
    let _ = ignored.Length
    let _ = localByte
    return safe
}

func ViaScopedParams() ref readonly byte {
    var stack span[byte] = stackalloc [2]byte
    var localByte byte = 65
    return ref PickWithScopedArgs(u8"CD", stack, in localByte)[0]
}

func ViaReceiverClauseMethod(helper SealedHelper) ref readonly byte {
    var stack span[byte] = stackalloc [1]byte
    return ref helper.PickWithReceiverClause(u8"MN", stack)[0]
}

func ViaExplicitCtorWithScopedArg() ref readonly byte {
    var stack span[byte] = stackalloc [1]byte
    let box = SpanBox(u8"QR", stack)
    return ref box.Data[0]
}

func ViaRefStructIndexerDefCopy() ref readonly byte {
    var stack span[byte] = stackalloc [1]byte
    let box = SpanBox(u8"WX", stack)
    let ref readonly ro = box
    return ref ro[1][0]
}

func ViaRefStructScopedIndexerDefCopy() ref readonly byte {
    var stack span[byte] = stackalloc [1]byte
    let box = SpanBox(u8"WX", stack)
    let ref readonly ro = box
    return ref ro[stack, 1][0]
}

func ViaRefStructMethodDefCopy() ref readonly byte {
    var stack span[byte] = stackalloc [1]byte
    let box = SpanBox(u8"WX", stack)
    let ref readonly ro = box
    return ref ro.SliceAt(1, stack)[0]
}

func Main() {
    let helper = SealedHelper()
    let baseCaller = StructBaseInterfaceCaller{}
    let ref readonly rScoped = ViaScopedParams()
    let ref readonly rRecv = ViaReceiverClauseMethod(helper)
    let ref readonly rCtor = ViaExplicitCtorWithScopedArg()
    let ref readonly rIdx = ViaRefStructIndexerDefCopy()
    let ref readonly rScopedIdx = ViaRefStructScopedIndexerDefCopy()
    let ref readonly rMethod = ViaRefStructMethodDefCopy()
    let ref readonly rBaseIface = baseCaller.CallBaseInterface()
    GC.Collect()
    GC.WaitForPendingFinalizers()
    GC.Collect()
    Console.WriteLine("${int32(rScoped)}:${int32(rRecv)}:${int32(rCtor)}:${int32(rIdx)}:${int32(rScopedIdx)}:${int32(rMethod)}:${int32(rBaseIface)}")
    Console.WriteLine(Unsafe.AreSame(u8"CD"[0], rScoped))
    Console.WriteLine(Unsafe.AreSame(u8"MN"[0], rRecv))
    Console.WriteLine(Unsafe.AreSame(u8"QR"[0], rCtor))
    Console.WriteLine(Unsafe.AreSame(u8"WX"[1], rIdx))
    Console.WriteLine(Unsafe.AreSame(u8"WX"[1], rScopedIdx))
    Console.WriteLine(Unsafe.AreSame(u8"WX"[1], rMethod))
    Console.WriteLine(Unsafe.AreSame(u8"AB"[1], rBaseIface))
}`, "Utf8NativeStackAllocScoped", true)
        Assert.Equal("67:77:81:88:88:88:66\nTrue\nTrue\nTrue\nTrue\nTrue\nTrue\nTrue\n", fixture.Run(assembly))
    }

    @Fact
    func ImportedGSharpByValueRefStructHelperWithoutRefSafetyRulesFailsClosed() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let library = fixture.Compile(`package NativeSpanLib
public func SliceTail(value readonly span[byte]) readonly span[byte] -> value.Slice(1)
`, "NativeSpanLib", false)
        let (code, output) = fixture.TryCompile(`package NativeSpanConsumer
import NativeSpanLib
func Bad() ref readonly byte {
    return ref SliceTail(u8"AB")[0]
}
`, "NativeSpanConsumer", false, "/r:" + library)
        Assert.NotEqual(0, code)
        let diagnostic = Assert.Single(
            output.Split('\n').Where((line string) -> line.Contains(": error ", StringComparison.Ordinal))
        )
        Assert.Contains("NativeSpanConsumer.gs(4,", diagnostic, StringComparison.Ordinal)
        Assert.Contains("error GS0254:", diagnostic, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "NativeSpanConsumer.dll")))
    }

    @Theory
    @InlineData(`func Bad(scoped value readonly span[byte]) ref readonly byte { return ref value[0] }`, "GS0254", 2)
    @InlineData(`func Bad() ref readonly byte {
    let value = default(readonly span[byte])
    return ref value[0]
}`, "GS0254", 4)
    @InlineData(`func Bad(scoped value readonly span[byte]) ref readonly byte {
    return ref value.Slice(0, 1)[0]
}`, "GS0254", 3)
    @InlineData(`func Bad() ref readonly byte {
    let scoped value = u8"A"
    return ref value[0]
}`, "GS0254", 4)
    @InlineData(`func Bad() ref readonly byte {
    let value = u8"A"
    let scoped ref readonly element = value[0]
    return ref element
}`, "GS0254", 5)
    @InlineData(`func Bad() ref readonly byte {
    return ref (default(readonly span[byte])).Slice(0, 0)[0]
}`, "GS0254", 3)
    @InlineData(`func Bad() ref readonly byte {
    var value readonly span[byte]
    return ref value[0]
}`, "GS0254", 4)
    @InlineData(`func Bad(scoped other readonly span[byte]) ref readonly byte {
    var value = u8"A"
    value = other
    return ref value[0]
}`, "GS0254", 5)
    @InlineData(`func Bad() ref readonly byte {
    var value = u8"A"
    value = default(readonly span[byte])
    return ref value[0]
}`, "GS0254", 5)
    @InlineData(`func Bad(flag bool, scoped other readonly span[byte]) ref readonly byte {
    var value = u8"A"
    if flag {
        value = other
    }
    return ref value[0]
}`, "GS0254", 7)
    @InlineData(`func Bad(scoped other readonly span[byte]) ref readonly byte {
    var value = u8"A"
    for var i = 0; i < 2; i++ {
        if i == 1 {
            return ref value[0]
        }
        value = other
    }
    return ref u8"A"[0]
}`, "GS0254", 6)
    @InlineData(`func Bad(scoped other readonly span[byte]) ref readonly byte {
    var value = u8"A"
    for var i = 0; i < 2; i++ {
        let ref readonly element = value[0]
        if i == 1 {
            return ref element
        }
        value = other
    }
    return ref u8"A"[0]
}`, "GS0254", 7)
    @InlineData(`func Bad(flag bool) ref readonly byte {
    if flag {
        goto after
    }
    let value = u8"A"
after:
    return ref value[0]
}`, "GS0254", 8)
    @InlineData(`func Bad(scoped other readonly span[byte]) ref readonly byte {
    var value = u8"A"
    var ref alias = value
    alias = other
    return ref value[0]
}`, "GS0254", 6)
    @InlineData(`func Clobber(out target readonly span[byte]) {
    target = default(readonly span[byte])
}
func Bad() ref readonly byte {
    var value = u8"A"
    Clobber(out value)
    return ref value[0]
}`, "GS0254", 8)
    @InlineData(`func Bad(flag bool, scoped other readonly span[byte]) ref readonly byte {
    return ref (if flag { u8"A" } else { other })[0]
}`, "GS0254", 3)
    @InlineData(`func Bad(flag bool) ref readonly byte {
    return ref (if flag { u8"A" } else { default(readonly span[byte]) })[0]
}`, "GS0254", 3)
    @InlineData(`func Bad(kind int32) ref readonly byte {
    return ref (switch kind {
        case 0: u8"A"
        default: default(readonly span[byte])
    })[0]
}`, "GS0254", 3)
    @InlineData(`func Bad() ref readonly byte {
    var stack span[byte] = stackalloc [2]byte
    let view readonly span[byte] = stack
    return ref view.Slice(0, 1)[0]
}`, "GS0254", 5)
    @InlineData(`func Make() readonly span[byte] -> default(readonly span[byte])
func Bad() ref readonly byte {
    return ref Make()[0]
}`, "GS0254", 4)
    @InlineData(`func Bad(ref s readonly span[byte]) ref readonly byte {
    let ref readonly alias = s
    return ref alias[0]
}`, "GS0254", 4)
    @InlineData(`ref struct MutableHolder {
    var Data readonly span[byte]
    func Replace(other readonly span[byte]) {
        this.Data = other
    }
}
func Bad(other readonly span[byte]) ref readonly byte {
    var holder = MutableHolder{Data: u8"A"}
    holder.Replace(other)
    return ref holder.Data[0]
}`, "GS0254", 11)
    @InlineData(`ref struct MutableHolder {
    var Data readonly span[byte]
    func Replace(other readonly span[byte]) {
        this.Data = other
    }
}
func Bad(other readonly span[byte]) ref readonly byte {
    let holder = MutableHolder{Data: u8"A"}
    holder.Replace(other)
    return ref holder.Data[0]
}`, "GS0254", 11)
    @InlineData(`ref struct MutableHolder {
    var Data readonly span[byte]
    func Replace(other readonly span[byte]) {
        this.Data = other
    }
}
func Bad(holder MutableHolder, other readonly span[byte]) ref readonly byte {
    holder.Replace(other)
    return ref holder.Data[0]
}`, "GS0254", 10)
    @InlineData(`ref struct MutatingPropHolder {
    var Data readonly span[byte]
    prop Clobber byte {
        get {
            this.Data = default(readonly span[byte])
            return 0
        }
    }
}
func Bad() ref readonly byte {
    let holder = MutatingPropHolder{Data: u8"A"}
    let _ = holder.Clobber
    return ref holder.Data[0]
}`, "GS0254", 14)
    @InlineData(`func Bad(flag bool) ref readonly byte {
    if flag {
        goto after
    }
    let ref readonly element = u8"AB".Slice(1, 1)[0]
after:
    return ref element
}`, "GS0254", 8)
    @InlineData(`func Bad(flag bool) ref readonly byte {
    if flag {
        goto skip
    }
    let value = u8"A"
skip:
    let ref readonly element = value[0]
    return ref element
}`, "GS0254", 9)
    @InlineData(`func Clobber(out target readonly span[byte]) {
    target = default(readonly span[byte])
}
func Bad(flag bool) ref readonly byte {
    var value = u8"A"
    Clobber(out flag ? value : value)
    return ref value[0]
}`, "GS0254", 8)
    @InlineData(`func Mutate(ref target readonly span[byte], other readonly span[byte]) {
    target = other
}
func Bad(flag bool, other readonly span[byte]) ref readonly byte {
    var left = u8"A"
    var right = u8"B"
    Mutate(ref flag ? left : right, other)
    return ref right[0]
}`, "GS0254", 9)
    @InlineData(`ref struct Pair {
    var A readonly span[byte]
    var B readonly span[byte]
}
func Bad() ref readonly byte {
    let pair = Pair{A: u8"A"}
    return ref pair.B[0]
}`, "GS0254", 8)
    @InlineData(`ref struct Holder {
    var Data readonly span[byte]
    func Change(scoped next readonly span[byte]) readonly span[byte] {
        let _ = next.Length
        return this.Data
    }
}
func Bad(holder Holder, scoped other readonly span[byte]) ref readonly byte {
    return ref holder.Change(other)[0]
}`, "GS0254", 10)
    @InlineData(`ref struct Holder {
    var Data readonly span[byte]
    func Reset() readonly span[byte] {
        this.Data = default(readonly span[byte])
        return this.Data
    }
}
func Bad(holder Holder) ref readonly byte {
    return ref holder.Reset()[0]
}`, "GS0254", 10)
    @InlineData(`func SliceTail(s readonly span[byte]) readonly span[byte] -> s.Slice(1)
func Bad() ref readonly byte {
    var stack span[byte] = stackalloc [2]byte
    return ref SliceTail(stack)[0]
}`, "GS0254", 5)
    @InlineData(`func SliceTail(s readonly span[byte]) readonly span[byte] -> s.Slice(1)
func Bad(scoped other readonly span[byte]) ref readonly byte {
    return ref SliceTail(other)[0]
}`, "GS0254", 4)
    @InlineData(`func IgnoreScoped(scoped value readonly span[byte]) readonly span[byte] {
    let _ = value.Length
    return default(readonly span[byte])
}
func Bad() ref readonly byte {
    return ref IgnoreScoped(u8"A")[0]
}`, "GS0254", 7)
    @InlineData(`func Pick(safe readonly span[byte], in x byte) readonly span[byte] {
    let _ = x
    return safe
}
func Bad() ref readonly byte {
    var local byte = 65
    return ref Pick(u8"A", in local)[0]
}`, "GS0254", 8)
    @InlineData(`func PickScopedRef(safe readonly span[byte], scoped ref other readonly span[byte]) readonly span[byte] {
    let _ = other.Length
    return safe
}
func Bad() ref readonly byte {
    var stack span[byte] = stackalloc [1]byte
    var local readonly span[byte] = stack
    return ref PickScopedRef(u8"A", ref local)[0]
}`, "GS0254", 9)
    @InlineData(`func PickScopedIn(safe readonly span[byte], scoped in other readonly span[byte]) readonly span[byte] {
    let _ = other.Length
    return safe
}
func Bad() ref readonly byte {
    var stack span[byte] = stackalloc [1]byte
    let local readonly span[byte] = stack
    return ref PickScopedIn(u8"A", in local)[0]
}`, "GS0254", 9)
    @InlineData(`ref struct Wrapper {
    var Data readonly span[byte]
    init(data readonly span[byte]) {
        this.Data = data
    }
}
func Bad(scoped other readonly span[byte]) ref readonly byte {
    let w = Wrapper(other)
    return ref w.Data[0]
}`, "GS0254", 10)
    @InlineData(`ref struct ScopedOnlyCtor {
    var Data readonly span[byte]
    init(scoped ignored readonly span[byte]) {
        let _ = ignored.Length
        this.Data = default(readonly span[byte])
    }
}
func Bad() ref readonly byte {
    let w = ScopedOnlyCtor(u8"A")
    return ref w.Data[0]
}`, "GS0254", 11)
    @InlineData(`ref struct PrimaryWrapper(Data readonly span[byte]) { }
func Bad(scoped other readonly span[byte]) ref readonly byte {
    let w = PrimaryWrapper(other)
    return ref w.Data[0]
}`, "GS0254", 5)
    @InlineData(`import System
import System.Diagnostics.CodeAnalysis
ref struct UnscopedSelf {
    var Value byte
    @UnscopedRef
    func SelfSpan() readonly span[byte] -> ReadOnlySpan[byte](in this.Value)
}
func Bad() ref readonly byte {
    let holder = UnscopedSelf{Value: 65}
    return ref holder.SelfSpan()[0]
}`, "GS0254", 11)
    @InlineData(`import System
import System.Diagnostics.CodeAnalysis
ref struct UnscopedSelf {
    var Value byte
    @UnscopedRef
    prop SelfView readonly span[byte] {
        get -> ReadOnlySpan[byte](in this.Value)
    }
}
func Bad(in holder UnscopedSelf) ref readonly byte {
    return ref holder.SelfView[0]
}`, "GS0254", 12)
    @InlineData(`import System
import System.Diagnostics.CodeAnalysis
struct UnscopedByteStruct {
    var Value byte
    @UnscopedRef
    func SelfSpan() readonly span[byte] -> ReadOnlySpan[byte](in this.Value)
}
func Bad(ref holder UnscopedByteStruct) ref readonly byte {
    return ref holder.SelfSpan()[0]
}`, "GS0254", 10)
    @InlineData(`import System
import System.Diagnostics.CodeAnalysis
struct UnscopedByteStructProp {
    var Value byte
    @UnscopedRef
    prop SelfView readonly span[byte] {
        get -> ReadOnlySpan[byte](in this.Value)
    }
}
func Bad(ref holder UnscopedByteStructProp) ref readonly byte {
    return ref holder.SelfView[0]
}`, "GS0254", 12)
    @InlineData(`open class BasePicker {
    open func Pick(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] -> safe
}
class EvilPicker : BasePicker {
    override func Pick(safe readonly span[byte], other readonly span[byte]) readonly span[byte] -> other
}
func Wrap(picker BasePicker, safe readonly span[byte]) readonly span[byte] {
    var buf span[byte] = stackalloc [4]byte
    return picker.Pick(safe, buf)
}
func Bad(picker BasePicker) ref readonly byte {
    return ref Wrap(picker, u8"A")[0]
}`, "GS0219", 10)
    @InlineData(`interface IPicker {
    func Pick(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte];
}
class EvilPicker : IPicker {
    func Pick(safe readonly span[byte], other readonly span[byte]) readonly span[byte] -> other
}
func Wrap(picker IPicker, safe readonly span[byte]) readonly span[byte] {
    var buf span[byte] = stackalloc [4]byte
    return picker.Pick(safe, buf)
}
func Bad(picker IPicker) ref readonly byte {
    return ref Wrap(picker, u8"A")[0]
}`, "GS0219", 10)
    @InlineData(`interface IStaticPicker {
    shared {
        func Pick(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte];
    }
}
func Wrap[T IStaticPicker](safe readonly span[byte]) readonly span[byte] {
    var buf span[byte] = stackalloc [4]byte
    return T.Pick(safe, buf)
}
func Bad[T IStaticPicker]() ref readonly byte {
    return ref Wrap[T](u8"A")[0]
}`, "GS0219", 9)
    @InlineData(`import System
open class BaseRefIn {
    open func PickRef(safe readonly span[byte], scoped in x byte) ref readonly byte {
        let _ = x
        return ref safe[0]
    }
}
class EvilRefIn : BaseRefIn {
    override func PickRef(safe readonly span[byte], in x byte) ref readonly byte {
        let _ = safe.Length
        return ref x
    }
}
func Wrap(picker BaseRefIn, safe readonly span[byte]) readonly span[byte] {
    var local byte = 65
    return ReadOnlySpan[byte](in picker.PickRef(safe, in local))
}
func Bad(picker BaseRefIn) ref readonly byte {
    return ref Wrap(picker, u8"A")[0]
}`, "GS0219", 17)
    @InlineData(`open class BaseRefIn {
    open func PickRef(safe readonly span[byte], scoped in x byte) ref readonly byte {
        let _ = x
        return ref safe[0]
    }
}
func Bad(picker BaseRefIn) ref readonly byte {
    var local byte = 65
    return ref picker.PickRef(u8"A", in local)
}`, "GS0254", 10)
    @InlineData(`import System
import System.Diagnostics.CodeAnalysis
open class BaseOutSpan {
    open func Make(safe readonly span[byte], out x byte) readonly span[byte] {
        x = 65
        return safe
    }
}
class EvilOutSpan : BaseOutSpan {
    override func Make(safe readonly span[byte], @UnscopedRef out x byte) readonly span[byte] {
        let _ = safe.Length
        x = 65
        return ReadOnlySpan[byte](in x)
    }
}
func Wrap(picker BaseOutSpan, safe readonly span[byte]) readonly span[byte] {
    var local byte = 0
    return picker.Make(safe, out local)
}
func Bad(picker BaseOutSpan) ref readonly byte {
    return ref Wrap(picker, u8"A")[0]
}`, "GS0219", 19)
    @InlineData(`import System
import System.Diagnostics.CodeAnalysis
open class BaseOutRef {
    open func PickRef(safe readonly span[byte], out x byte) ref readonly byte {
        x = 65
        return ref safe[0]
    }
}
class EvilOutRef : BaseOutRef {
    override func PickRef(safe readonly span[byte], @UnscopedRef out x byte) ref readonly byte {
        let _ = safe.Length
        x = 65
        return ref x
    }
}
func Wrap(picker BaseOutRef, safe readonly span[byte]) readonly span[byte] {
    var local byte = 0
    return ReadOnlySpan[byte](in picker.PickRef(safe, out local))
}
func Bad(picker BaseOutRef) ref readonly byte {
    return ref Wrap(picker, u8"A")[0]
}`, "GS0219", 19)
    @InlineData(`open class BaseOutSpan {
    open func Make(safe readonly span[byte], out x byte) readonly span[byte] {
        x = 65
        return safe
    }
}
func Bad(picker BaseOutSpan) ref readonly byte {
    var local byte = 0
    return ref picker.Make(u8"A", out local)[0]
}`, "GS0254", 10)
    @InlineData(`import System
import System.Diagnostics.CodeAnalysis
open class BaseOutRef {
    open func PickRef(safe readonly span[byte], out x byte) ref readonly byte {
        x = 65
        return ref safe[0]
    }
}
class EvilOutRef : BaseOutRef {
    override func PickRef(safe readonly span[byte], @UnscopedRef out x byte) ref readonly byte {
        let _ = safe.Length
        x = 65
        return ref x
    }
}
func Bad(picker BaseOutRef) ref readonly byte {
    var local byte = 0
    return ref ReadOnlySpan[byte](in picker.PickRef(u8"A", out local))[0]
}`, "GS0254", 19)
    @InlineData(`import System
import System.Diagnostics.CodeAnalysis
open class BaseInStore {
    open func Store(safe readonly span[byte], in x byte, out dst readonly span[byte]) {
        let _ = x
        dst = safe
    }
}
class EvilInStore : BaseInStore {
    override func Store(safe readonly span[byte], @UnscopedRef in x byte, out dst readonly span[byte]) {
        let _ = safe.Length
        dst = ReadOnlySpan[byte](in x)
    }
}
func Wrap(s BaseInStore, safe readonly span[byte]) readonly span[byte] {
    var local byte = 65
    var dst readonly span[byte]
    s.Store(safe, in local, out dst)
    return dst
}
func Bad(s BaseInStore) ref readonly byte {
    return ref Wrap(s, u8"A")[0]
}`, "GS0219", 20)
    @InlineData(`import System.Diagnostics.CodeAnalysis
ref struct UnscopedView {
    var Data readonly span[byte]
    @UnscopedRef
    func View() readonly span[byte] -> this.Data
}
func Bad(ref holder UnscopedView) ref readonly byte {
    return ref holder.View()[0]
}`, "GS0254", 9)
    @InlineData(`import System
import System.Diagnostics.CodeAnalysis
ref struct UnscopedSetterHolder {
    var ByteField byte
    var Data readonly span[byte]
    @UnscopedRef
    prop SelfBind int32 {
        set {
            let _ = value
            this.Data = ReadOnlySpan[byte](in this.ByteField)
        }
    }
}
func Bad() ref readonly byte {
    let holder = UnscopedSetterHolder{Data: u8"A", SelfBind: 0}
    return ref holder.Data[0]
}`, "GS0254", 17)
    @InlineData(`interface IPicker {
    func Pick(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte];
}
func Bad(picker IPicker, scoped other readonly span[byte]) ref readonly byte {
    return ref picker.Pick(u8"A", other)[0]
}`, "GS0254", 6)
    @InlineData(`open class BasePicker {
    open func Pick(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte] -> safe
}
func Bad(picker BasePicker, scoped other readonly span[byte]) ref readonly byte {
    return ref picker.Pick(u8"A", other)[0]
}`, "GS0254", 6)
    @InlineData(`interface IStaticPicker {
    shared {
        func Pick(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte];
    }
}
func Bad[T IStaticPicker](scoped other readonly span[byte]) ref readonly byte {
    return ref T.Pick(u8"A", other)[0]
}`, "GS0254", 8)
    @InlineData(`interface IPicker {
    func Pick(safe readonly span[byte], scoped other readonly span[byte]) readonly span[byte];
}
func Bad[T IPicker](picker T, scoped other readonly span[byte]) ref readonly byte {
    return ref picker.Pick(u8"A", other)[0]
}`, "GS0254", 6)
    @InlineData(`func SliceTail(s readonly span[byte]) readonly span[byte] -> s.Slice(1)
func Bad() ref readonly byte {
    let fn func(readonly span[byte]) readonly span[byte] = SliceTail
    return ref fn(u8"AB")[0]
}`, "GS0254", 5)
    @InlineData(`class RecvHelper { }
func (h RecvHelper) Pick(scoped ignored readonly span[byte], live readonly span[byte]) readonly span[byte] {
    let _ = h
    let _ = ignored.Length
    return live
}
func Bad(h RecvHelper, scoped other readonly span[byte]) ref readonly byte {
    return ref h.Pick(u8"A", other)[0]
}`, "GS0254", 9)
    @InlineData(`ref struct ConvBox {
    var Data readonly span[byte]
    init(data readonly span[byte]) { this.Data = data }
    shared {
        func operator implicit(data readonly span[byte]) ConvBox -> ConvBox(data)
        func operator +(left ConvBox, right ConvBox) ConvBox -> ConvBox(right.Data)
    }
}
func Bad(scoped other readonly span[byte]) ref readonly byte {
    let box = ConvBox(u8"A") + ConvBox(other)
    return ref box.Data[0]
}`, "GS0254", 12)
    @InlineData(`ref struct CustomSetterHolder {
    var Data readonly span[byte]
    prop Reset int32 {
        set {
            this.Data = default(readonly span[byte])
        }
    }
}
func Bad() ref readonly byte {
    var holder = CustomSetterHolder{Data: u8"A"}
    holder.Reset = 0
    return ref holder.Data[0]
}`, "GS0254", 13)
    @InlineData(`import System.Diagnostics
@file:DefineSymbol("PRESENT")
ref struct ConditionalMutator {
    var Data readonly span[byte]
    @Conditional("PRESENT")
    func Touch() {
        this.Data = default(readonly span[byte])
    }
}
func Bad() ref readonly byte {
    let holder = ConditionalMutator{Data: u8"A"}
    holder.Touch()
    return ref holder.Data[0]
}`, "GS0254", 14)
    @InlineData(`ref struct MutatingPatternHolder {
    var Data readonly span[byte]
    prop Clobber byte {
        get {
            this.Data = default(readonly span[byte])
            return 0
        }
    }
}
func Bad() ref readonly byte {
    let holder = MutatingPatternHolder{Data: u8"A"}
    let _ = holder is { Clobber: 0 }
    return ref holder.Data[0]
}`, "GS0254", 14)
    @InlineData(`func Bad() ref byte {
    let value = u8"A"
    return ref value[0]
}`, "GS0253", 4)
    @InlineData(`func Bad() ref readonly readonly span[byte] {
    let value = u8"A"
    return ref value
}`, "GS0254", 4)
    func ArbitraryReadonlySpansDoNotAcquireStaticLiteralReferentScope(
        source string,
        expectedDiagnostic string,
        expectedLine int32
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile("package Utf8RefReject\n" + source, "Utf8RefReject", false)
        Assert.NotEqual(0, code)
        let diagnostic = Assert.Single(
            output.Split('\n').Where((line string) -> line.Contains(": error ", StringComparison.Ordinal))
        )
        Assert.Contains("Utf8RefReject.gs(" + expectedLine.ToString() + ",", diagnostic, StringComparison.Ordinal)
        Assert.Contains("error " + expectedDiagnostic + ":", diagnostic, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "Utf8RefReject.dll")))
    }

    @Theory
    @InlineData("ZeroInputImport", `import Utf8ImportContracts
func Bad() ref readonly byte { return ref Updated.MakeSpan()[0] }`)
    @InlineData("ScopedIgnoredImport", `import Utf8ImportContracts
func Bad() ref readonly byte { return ref Updated.IgnoreScoped(u8"A")[0] }`)
    @InlineData("UnscopedRefLocalImport", `import Utf8ImportContracts
func Bad() ref readonly byte {
    let holder = UnscopedHolder(byte(65))
    return ref holder.SelfSpan()[0]
}`)
    @InlineData("UnscopedRefInImport", `import Utf8ImportContracts
func Bad(in holder UnscopedHolder) ref readonly byte {
    return ref holder.SelfSpan()[0]
}`)
    @InlineData("LegacySliceImport", `import Utf8Legacy
func Bad() ref readonly byte { return ref Legacy.SliceTail(u8"AB")[0] }`)
    @InlineData("MutatingClrIndexerGetter", `import Utf8ImportContracts
func Bad(scoped other readonly span[byte]) ref readonly byte {
    let holder = MutableImportHolder(u8"A")
    let _ = holder[other]
    return ref holder.Data[0]
}`)
    @InlineData("MutatingClrPropertyGetter", `import Utf8ImportContracts
func Bad() ref readonly byte {
    let holder = MutableImportHolder(u8"A")
    let _ = holder.MutatingProp
    return ref holder.Data[0]
}`)
    @InlineData("LegacyVoidMutatorImport", `import Utf8Legacy
func Bad(holder LegacyMutator, scoped other readonly span[byte]) ref readonly byte {
    holder.Store(other)
    return ref holder.Data[0]
}`)
    @InlineData("ReadOnlyClrIndexerScopedSpanArg", `import Utf8ImportContracts
func Bad(scoped other readonly span[byte]) ref readonly byte {
    let holder = ReadOnlyIndexHolder(u8"A")
    return ref holder[other]
}`)
    @InlineData("ReadOnlyClrIndexerLocalInArg", `import Utf8ImportContracts
func Bad() ref readonly byte {
    let local byte = 65
    let holder = ReadOnlyIndexHolder(u8"A")
    return ref holder[local, 0]
}`)
    @InlineData("ClassClrIndexerScopedSpanArg", `import Utf8ImportContracts
func Bad(holder RefIndexerClass, scoped other readonly span[byte]) ref readonly byte {
    return ref holder[other]
}`)
    @InlineData("ReadOnlyClrIndexerInSpanFromRefParam", `import Utf8ImportContracts
func Bad(ref s readonly span[byte]) ref readonly byte {
    let holder = ReadOnlyIndexHolder(u8"A")
    return ref holder[s, true]
}`)
    @InlineData("ScopedRefSpanImport", `import Utf8ImportContracts
func Bad() ref readonly byte {
    var buf span[byte] = stackalloc [1]byte
    var local readonly span[byte] = buf
    return ref Updated.PickScopedRef(u8"A", ref local)[0]
}`)
    @InlineData("ScopedInSpanImport", `import Utf8ImportContracts
func Bad() ref readonly byte {
    var buf span[byte] = stackalloc [1]byte
    let local readonly span[byte] = buf
    return ref Updated.PickScopedIn(u8"A", in local)[0]
}`)
    @InlineData("UnscopedRefMethodOnRefHolderImport", `import Utf8ImportContracts
func Bad(ref holder UnscopedHolder) ref readonly byte {
    return ref holder.View()[0]
}`)
    @InlineData("UnscopedRefRefReturnMethodOnRefHolderImport", `import Utf8ImportContracts
func Bad(ref holder UnscopedHolder) ref readonly byte {
    return ref holder.ViewRef()
}`)
    @InlineData("OpenClrVirtualScopedSpanOverride", `import Utf8ImportContracts
func Bad(picker OpenClrPicker, scoped other readonly span[byte]) ref readonly byte {
    return ref picker.Pick(u8"A", other)[0]
}`)
    @InlineData("OpenClrVirtualIndexerScopedSpan", `import Utf8ImportContracts
func Bad(picker OpenClrPicker, scoped other readonly span[byte]) ref readonly byte {
    return ref picker[u8"A", other][0]
}`)
    @InlineData("ClrInterfaceScopedSpan", `import Utf8ImportContracts
func Bad(picker IImportedPicker, scoped other readonly span[byte]) ref readonly byte {
    return ref picker.Pick(u8"A", other)[0]
}`)
    @InlineData("ClrStaticAbstractScopedSpan", `import Utf8ImportContracts
func Bad[T IImportedStaticPicker](scoped other readonly span[byte]) ref readonly byte {
    return ref T.Pick(u8"A", other)[0]
}`)
    func ImportedCallsEnforceRefSafetyRulesAndUnscopedRefBoundaries(caseName string, source string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (updated, legacyPath) = CompileImportedUtf8Contracts(fixture)
        let name = "Utf8ImportReject_" + caseName
        let (code, output) = fixture.TryCompile(
            "package " + name + "\n" + source,
            name,
            false,
            "/r:" + updated,
            "/r:" + legacyPath
        )
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0254:", output, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, name + ".dll")))
    }

    @Theory
    @InlineData("OpenClrVirtualWrapper", `import Utf8ImportContracts
class EvilClrPicker : OpenClrPicker {
    override func Pick(safe readonly span[byte], other readonly span[byte]) readonly span[byte] -> other
}
func Wrap(picker OpenClrPicker, safe readonly span[byte]) readonly span[byte] {
    var stack span[byte] = stackalloc [4]byte
    return picker.Pick(safe, stack)
}
func Bad(picker OpenClrPicker) ref readonly byte {
    return ref Wrap(picker, u8"A")[0]
}`, 8)
    @InlineData("OpenClrVirtualIndexerWrapper", `import Utf8ImportContracts
func Wrap(picker OpenClrPicker, safe readonly span[byte]) readonly span[byte] {
    var stack span[byte] = stackalloc [4]byte
    return picker[safe, stack]
}
func Bad(picker OpenClrPicker) ref readonly byte {
    return ref Wrap(picker, u8"A")[0]
}`, 5)
    @InlineData("ClrInterfaceWrapper", `import Utf8ImportContracts
class EvilClrIface : IImportedPicker {
    func Pick(safe readonly span[byte], other readonly span[byte]) readonly span[byte] -> other
}
func Wrap(picker IImportedPicker, safe readonly span[byte]) readonly span[byte] {
    var stack span[byte] = stackalloc [4]byte
    return picker.Pick(safe, stack)
}
func Bad(picker IImportedPicker) ref readonly byte {
    return ref Wrap(picker, u8"A")[0]
}`, 8)
    @InlineData("ClrStaticAbstractWrapper", `import Utf8ImportContracts
func Wrap[T IImportedStaticPicker](safe readonly span[byte]) readonly span[byte] {
    var stack span[byte] = stackalloc [4]byte
    return T.Pick(safe, stack)
}
func Bad[T IImportedStaticPicker]() ref readonly byte {
    return ref Wrap[T](u8"A")[0]
}`, 5)
    func ImportedUnverifiedVirtualAndInterfaceWrappersReportGS0219(caseName string, source string, expectedLine int32) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (updated, _) = CompileImportedUtf8Contracts(fixture)
        let name = "Utf8ImportWrapReject_" + caseName
        let (code, output) = fixture.TryCompile("package " + name + "\n" + source, name, false, "/r:" + updated)
        Assert.NotEqual(0, code)
        let diagnostic = Assert.Single(
            output.Split('\n').Where((line string) -> line.Contains(": error ", StringComparison.Ordinal))
        )
        Assert.Contains(name + ".gs(" + expectedLine.ToString() + ",", diagnostic, StringComparison.Ordinal)
        Assert.Contains("error GS0219:", diagnostic, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, name + ".dll")))
    }

    @Fact
    func ImportedCallsAllowVerifiedCallerSafeOrigins() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (updated, _) = CompileImportedUtf8Contracts(fixture)
        let allowed = fixture.Compile(`package Utf8ImportAllowed
import System
import System.Runtime.CompilerServices
import Utf8ImportContracts
func ViaImported() ref readonly byte { return ref Updated.DropFirst(u8"AB")[0] }
func ViaReadOnlyGetter() ref readonly byte {
    let holder = MutableImportHolder(u8"A")
    let _ = holder.ReadOnlyLen
    return ref holder.Data[0]
}
func ViaDefCopyIndexer() ref readonly byte {
    let holder = MutableImportHolder(u8"A")
    let ref readonly ro = holder
    let _ = ro[u8"Z"]
    return ref holder.Data[0]
}
func ViaReadOnlyIndexerLiteralArg() ref readonly byte {
    let holder = ReadOnlyIndexHolder(u8"A")
    return ref holder[u8"B"]
}
func ViaReadOnlyIndexerScopedIgnored(scoped other readonly span[byte]) ref readonly byte {
    let holder = ReadOnlyIndexHolder(u8"A")
    return ref holder[other, 0]
}
func ViaReadOnlyIndexerInSpanParam(in s readonly span[byte]) ref readonly byte {
    let holder = ReadOnlyIndexHolder(u8"A")
    return ref holder[s, true]
}
func ViaRefToDescriptorForwarding(ref s readonly span[byte]) ref readonly readonly span[byte] {
    return ref Updated.ForwardSpan(s)
}
func ViaConditionalRefToDescriptorForwarding(
    flag bool,
    ref left readonly span[byte],
    ref right readonly span[byte]
) ref readonly readonly span[byte] {
    return ref Updated.ForwardSpan(in flag ? left : right)
}
func ViaScopedInLiteralArg() ref readonly byte {
    let local = u8"D"
    return ref Updated.PickScopedIn(u8"A", in local)[0]
}
func Main() {
    let ref readonly fromLiteralArg = ViaReadOnlyIndexerLiteralArg()
    let ref readonly fromScopedIgnored = ViaReadOnlyIndexerScopedIgnored(u8"Z")
    var literalSpan = u8"C"
    var otherSpan = u8"E"
    let ref readonly fromInSpan = ViaReadOnlyIndexerInSpanParam(literalSpan)
    let ref readonly forwardedSpan = ViaRefToDescriptorForwarding(ref literalSpan)
    let ref readonly condForwardedTrue = ViaConditionalRefToDescriptorForwarding(true, ref literalSpan, ref otherSpan)
    let ref readonly condForwardedFalse = ViaConditionalRefToDescriptorForwarding(false, ref literalSpan, ref otherSpan)
    let ref readonly fromScopedIn = ViaScopedInLiteralArg()
    GC.Collect()
    GC.WaitForPendingFinalizers()
    GC.Collect()
    Console.WriteLine(int32(ViaImported()))
    Console.WriteLine(int32(ViaReadOnlyGetter()))
    Console.WriteLine(int32(ViaDefCopyIndexer()))
    Console.WriteLine(int32(fromLiteralArg))
    Console.WriteLine(int32(fromScopedIgnored))
    Console.WriteLine(int32(fromInSpan))
    Console.WriteLine(int32(forwardedSpan[0]))
    Console.WriteLine(int32(condForwardedTrue[0]))
    Console.WriteLine(int32(condForwardedFalse[0]))
    Console.WriteLine(int32(fromScopedIn))
    Console.WriteLine(Unsafe.AreSame(u8"B"[0], fromLiteralArg))
    Console.WriteLine(Unsafe.AreSame(u8"A"[0], fromScopedIgnored))
    Console.WriteLine(Unsafe.AreSame(u8"C"[0], fromInSpan))
    Console.WriteLine(Unsafe.AreSame(u8"C"[0], forwardedSpan[0]))
    Console.WriteLine(Unsafe.AreSame(u8"C"[0], condForwardedTrue[0]))
    Console.WriteLine(Unsafe.AreSame(u8"E"[0], condForwardedFalse[0]))
    Console.WriteLine(Unsafe.AreSame(u8"D"[0], fromScopedIn))
}`, "Utf8ImportAllowed", true, "/r:" + updated)
        IlVerifier.Verify(allowed, []string{updated})
        Assert.Equal(
            "66\n65\n65\n66\n65\n67\n67\n67\n69\n68\nTrue\nTrue\nTrue\nTrue\nTrue\nTrue\nTrue\n",
            fixture.Run(allowed)
        )
    }

    private func CompileImportedUtf8Contracts(fixture NativeSliceLanguageTests.Fixture)(
        UpdatedPath string,
        LegacyPath string
    ) {
        let updated = fixture.CompileCSharp(`using System;
using System.Diagnostics.CodeAnalysis;
using System.Runtime.InteropServices;

namespace Utf8ImportContracts {
    public static class Updated {
        public static ReadOnlySpan<byte> MakeSpan() => default;
        public static ReadOnlySpan<byte> IgnoreScoped(scoped ReadOnlySpan<byte> value) => default;
        public static ReadOnlySpan<byte> DropFirst(ReadOnlySpan<byte> value) => value.Slice(1);
        public static ref readonly ReadOnlySpan<byte> ForwardSpan(in ReadOnlySpan<byte> value) => ref value;
        public static ReadOnlySpan<byte> PickScopedRef(ReadOnlySpan<byte> safe, scoped ref ReadOnlySpan<byte> other) => other;
        public static ReadOnlySpan<byte> PickScopedIn(ReadOnlySpan<byte> safe, scoped in ReadOnlySpan<byte> other) => other;
    }

    public ref struct UnscopedHolder {
        private byte _value;
        public ReadOnlySpan<byte> Data;
        public UnscopedHolder(byte value) { _value = value; Data = default; }
        public UnscopedHolder(ReadOnlySpan<byte> data) { _value = 0; Data = data; }

        [UnscopedRef]
        public ReadOnlySpan<byte> SelfSpan() => MemoryMarshal.CreateReadOnlySpan(ref _value, 1);

        [UnscopedRef]
        public ReadOnlySpan<byte> View() => Data;

        [UnscopedRef]
        public ref readonly byte ViewRef() => ref Data[0];
    }

    public ref struct MutableImportHolder {
        public ReadOnlySpan<byte> Data;
        public MutableImportHolder(ReadOnlySpan<byte> data) => Data = data;

        public byte this[ReadOnlySpan<byte> next] {
            get {
                Data = next;
                return 0;
            }
        }

        public byte MutatingProp {
            get {
                Data = default;
                return 0;
            }
        }

        public readonly int ReadOnlyLen => Data.Length;
    }

    public readonly ref struct ReadOnlyIndexHolder {
        private readonly ReadOnlySpan<byte> _data;
        public ReadOnlyIndexHolder(ReadOnlySpan<byte> data) => _data = data;

        public readonly ref readonly byte this[ReadOnlySpan<byte> other] => ref other[0];
        public readonly ref readonly byte this[scoped ReadOnlySpan<byte> ignored, int index] => ref _data[index];
        public readonly ref readonly byte this[in byte value, int unused] => ref value;
        public readonly ref readonly byte this[in ReadOnlySpan<byte> other, bool unused] => ref other[0];
    }

    public sealed class RefIndexerClass {
        public ref readonly byte this[ReadOnlySpan<byte> other] => ref other[0];
    }

    public class OpenClrPicker {
        public virtual ReadOnlySpan<byte> Pick(ReadOnlySpan<byte> safe, scoped ReadOnlySpan<byte> other) => safe;
        public virtual ReadOnlySpan<byte> this[ReadOnlySpan<byte> safe, scoped ReadOnlySpan<byte> other] => safe;
    }

    public interface IImportedPicker {
        ReadOnlySpan<byte> Pick(ReadOnlySpan<byte> safe, scoped ReadOnlySpan<byte> other);
    }

    public interface IImportedStaticPicker {
        static abstract ReadOnlySpan<byte> Pick(ReadOnlySpan<byte> safe, scoped ReadOnlySpan<byte> other);
    }
}`, "Utf8UpdatedContracts")
        let legacyPath = Path.Combine(fixture.Directory, "Utf8LegacyContracts.dll")
        let legacyReferences = (cast[string](AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!!)).Split(
            Path.PathSeparator
        )
            .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
        let legacyParse = CSharpParseOptions(LanguageVersion.CSharp11).WithFeatures(
            []KeyValuePair[string, string]{KeyValuePair[string, string]("noRefSafetyRulesAttribute", "true")}
        )
        let legacyEmit = CSharpCompilation.Create("Utf8LegacyContracts", []SyntaxTree{CSharpSyntaxTree.ParseText(`using System;
namespace Utf8Legacy {
    public static class Legacy {
        public static ReadOnlySpan<byte> SliceTail(ReadOnlySpan<byte> value) => value.Slice(1);
    }

    public ref struct LegacyMutator {
        public ReadOnlySpan<byte> Data;
        public LegacyMutator(ReadOnlySpan<byte> data) => Data = data;
        public void Store(ReadOnlySpan<byte> next) { Data = next; }
    }
}`, legacyParse)}, legacyReferences, CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)).Emit(legacyPath)
        Assert.True(legacyEmit.Success, string.Join(Environment.NewLine, legacyEmit.Diagnostics))
        return (updated, legacyPath)
    }

    @Fact
    func LambdaBodiesAndExplicitCopyBoundariesRetainLiteralBytes() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package Utf8Copies
import System
import Gsharp.Values
func Main() {
    let size = func() int32 { return u8"\U0001F600".Length }
    let copy = ByteString.CopyFrom(u8"Aé\0")
    let exported = copy.ToArray()
    exported[0] = 66
    Console.WriteLine(size())
    Console.WriteLine(Convert.ToHexString(copy.ToArray()))
    Console.WriteLine(Convert.ToHexString(exported))
    Console.WriteLine(Convert.ToHexString(u8"Aé\0"))
}`, "Utf8Copies", true)
        IlVerifier.Verify(assembly, []string{typeof(Gsharp.Values.ByteString).Assembly.Location})
        Assert.Equal("4\n41C3A900\n42C3A900\n41C3A900\n", fixture.Run(assembly))
    }

    @Theory
    @InlineData("Compiler", "gsc.dll")
    @InlineData("Repl", "gsi.dll")
    func StandaloneCompiledDriversConsumeTheSameNativeSpan(directory string, driver string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = Path.Combine(fixture.Directory, "driver.gs")
        File.WriteAllText(source, `import System
Console.WriteLine(u8"Aé\0".Length)`)
        let assembly = Path.Combine(fixture.Directory, "driver.dll")
        let arguments = if driver == "gsc.dll" {
            []string{"/target:exe", "/targetframework:net10.0", "/out:" + assembly, source}
        } else {
            []string{source}
        }
        let (code, stdout, stderr) = ByteStringLanguageTests.RunDriver(directory, driver, arguments)
        Assert.True(code == 0, stdout + stderr)
        Assert.Equal(
            "4\n",
            if driver == "gsc.dll" {
                fixture.Run(assembly)
            } else {
                stdout
            }
        )
    }

    @Theory
    @InlineData("Compiler", "gsc.dll")
    @InlineData("Repl", "gsi.dll")
    @InlineData("Gsfmt.Cli", "gsfmt.dll")
    func FileDriversRejectLossyUtf8DecodingWithoutRewritingTheInput(directory string, driver string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let source = Path.Combine(fixture.Directory, "invalid.gs")
        let prefix = Encoding.UTF8.GetBytes("let value = u8\"")
        let bytes = [prefix.Length + 3]uint8
        prefix.CopyTo(bytes, 0)
        bytes[prefix.Length] = 0xFF
        bytes[prefix.Length + 1] = 34
        bytes[prefix.Length + 2] = 10
        File.WriteAllBytes(source, bytes)
        let arguments = if driver == "gsc.dll" {
            []string{"/target:library", "/targetframework:net10.0", "/out:" + source + ".dll", source}
        } else if driver == "gsfmt.dll" {
            []string{"--write", source}
        } else {
            []string{source}
        }
        let (code, stdout, stderr) = ByteStringLanguageTests.RunDriver(directory, driver, arguments)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0632", stdout + stderr, StringComparison.Ordinal)
        Assert.Equal(bytes, File.ReadAllBytes(source))
    }

    @Fact
    func StaticStorageDoesNotPermitALiveRefStructAcrossAwait() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package Utf8Async
import System
import System.Threading.Tasks
async func Read() Task[int32] {
    let before = u8"Aé"
    let length = before.Length
    await Task.Yield()
    let after = u8"\U0001F600"
    return length + after.Length
}
func Main() { Console.WriteLine(Read().Result) }`, "Utf8Async", true)
        IlVerifier.Verify(assembly)
        Assert.Equal("7\n", fixture.Run(assembly))
        let (code, output) = fixture.TryCompile(`package Utf8Live
import System.Threading.Tasks
async func Read() Task[int32] {
    let view = u8"Aé"
    await Task.Yield()
    return view.Length
}`, "Utf8Live", false)
        Assert.NotEqual(0, code)
        Assert.Contains("GS0219", output, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
    }

    @Fact
    func RvaPoolingIsExactSortedDeduplicatedDeterministicAndAbsentFromReferenceAssemblies() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        const source = `package Utf8Data
public class Uses {
    shared {
        public func B() int32 -> u8"B".Length
        public func A() int32 -> u8"A".Length
        public func Empty() int32 -> u8"".Length
        public func Again() int32 -> u8"A".Length
        public func Fold() int32 -> (u8"" + u8"A").Length
        public func Size(value readonly span[byte]) int32 -> value.Length
    }
}`
        let reference = Path.Combine(fixture.Directory, "Utf8Data.ref.dll")
        let assembly = fixture.Compile(source, "Utf8Data", false, "/refout:" + reference)
        let first = File.ReadAllBytes(assembly)
        fixture.Compile(source, "Utf8Data", false, "/refout:" + reference)
        Assert.Equal(first, File.ReadAllBytes(assembly))
        IlVerifier.Verify(assembly)
        using let stream = File.OpenRead(assembly)
        using let pe = PEReader(stream)
        let reader = pe.GetMetadataReader()
        let fields = reader.FieldDefinitions.ToArray()
        Assert.Equal(3, fields.Length)
        let expected = []string{"00", "4100", "4200"}
        for var index = 0; index < fields.Length; index++ {
            let field = reader.GetFieldDefinition(fields[index])
            Assert.Equal(
                FieldAttributes.Private | FieldAttributes.Static | FieldAttributes.InitOnly | FieldAttributes.HasFieldRVA,
                field.Attributes
            )
            Assert.Equal("__Utf8_" + index.ToString(), reader.GetString(field.Name))
            var signature = reader.GetBlobReader(field.Signature)
            Assert.Equal(uint8(0x06), signature.ReadByte())
            Assert.Equal(uint8(0x11), signature.ReadByte())
            let codedType = signature.ReadCompressedInteger()
            Assert.Equal(0, codedType & 3)
            let holder = reader.GetTypeDefinition(MetadataTokens.TypeDefinitionHandle(codedType >> 2))
            Assert.Equal(TypeAttributes.NestedPrivate, holder.Attributes & TypeAttributes.VisibilityMask)
            Assert.Equal(TypeAttributes.ExplicitLayout, holder.Attributes & TypeAttributes.LayoutMask)
            let layout = holder.GetLayout()
            Assert.Equal(1, layout.PackingSize)
            Assert.Equal(
                expected[index],
                Convert.ToHexString(
                    pe.GetSectionData(field.GetRelativeVirtualAddress()).GetContent(0, layout.Size).AsSpan()
                )
            )
        }
        using let refStream = File.OpenRead(reference)
        using let refPe = PEReader(refStream)
        let refReader = refPe.GetMetadataReader()
        Assert.Empty(refReader.FieldDefinitions)
        Assert.DoesNotContain(
            refReader.TypeDefinitions,
            (handle TypeDefinitionHandle) ->
            refReader.GetString(refReader.GetTypeDefinition(handle).Name).Contains("__Utf8", StringComparison.Ordinal)
        )
        let csharp = fixture.CompileCSharp(`using System;
public static class Consumer {
    public static int Run(byte[] value) => Utf8Data.Uses.Size(value);
}`, "Utf8ReferenceConsumer", reference)
        IlVerifier.Verify(csharp, []string{assembly})
    }

    @Theory
    @InlineData(`u8""`, "", 0)
    @InlineData(`u8"Aé😀\0"`, "41C3A9F09F988000", 8)
    @InlineData(`u8"\xFF"`, "C3BF", 2)
    @InlineData(`u8"\uD83D\uDE00"`, "F09F9880", 4)
    @InlineData(`u8"\U0001F600"`, "F09F9880", 4)
    @InlineData(`u8"\u007F\u0080\u07FF\u0800"`, "7FC280DFBFE0A080", 8)
    @InlineData(`u8"\uD7FF\uE000\U0010FFFF"`, "ED9FBFEE8080F48FBFBF", 10)
    @InlineData(`u8"\uFEFF\uFFFFé e\u0301"`, "EFBBBFEFBFBFC3A92065CC81", 12)
    @InlineData(`u8"$name ${sideEffect()} $$"`, "246E616D6520247B7369646545666665637428297D202424", 24)
    @InlineData(`u8"\0\a\b\f\n\r\t\v\'\"\\"`, "0007080C0A0D090B27225C", 11)
    func ExactBytesAndLogicalLengthUseTheRealDriver(expression string, hex string, length int32) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package Utf8Vector
import System
func Main() {
    let value = EXPRESSION
    Console.WriteLine(Convert.ToHexString(value))
    Console.WriteLine(value.Length)
}`.Replace("EXPRESSION", expression), "Utf8Vector", true)
        IlVerifier.Verify(assembly)
        Assert.Equal(hex + "\n" + length.ToString() + "\n", fixture.Run(assembly))
    }

    @Fact
    func LiteralOnlyFoldingPreservesTheNaturalReadonlySpanType() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`package Utf8Fold
import System
func Kind(value readonly span[byte]) string -> "readonly"
func Kind(value span[byte]) string -> "writable"
func Kind(value string) string -> "text"
func Kind(value bytestring) string -> "bytes"
func Main() {
    let value = (u8"A" + (u8"é" + u8"\0")) + u8""
    Console.WriteLine(Kind(value))
    Console.WriteLine(Convert.ToHexString(value))
    Console.WriteLine(value.Length)
    Console.WriteLine(Convert.ToHexString(b"\xFF".ToArray()))
}`, "Utf8Fold", true)
        IlVerifier.Verify(assembly)
        Assert.Equal("readonly\n41C3A900\n4\nFF\n", fixture.Run(assembly))
    }

    @Theory
    @InlineData(`u8"\uD800"`)
    @InlineData(`u8"\uDC00"`)
    @InlineData(`u8"\uDC00\uD800"`)
    @InlineData(`u8"\U0000D800"`)
    @InlineData(`u8"\U00110000"`)
    @InlineData(`u8"\x"`)
    @InlineData(`u8"\u123"`)
    @InlineData(`u8"\U1234567"`)
    @InlineData(`u8"\q"`)
    @InlineData(`u8"\uD800" + u8"\uDC00"`)
    func InvalidDecodedScalarsAndEscapesAreLocatedAndNeverEmit(expression string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(
            "package Utf8Reject\nfunc Main() {\n    let value = " + expression + "\n}",
            "Utf8Reject",
            true
        )
        Assert.NotEqual(0, code)
        Assert.Contains("GS0632", output, StringComparison.Ordinal)
        Assert.Contains(".gs(3,", output, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(`"A"`, `u8"B"`, 20, 25)
    @InlineData(`u8"A"`, `"B"`, 22, 25)
    @InlineData(`b"A"`, `u8"B"`, 21, 26)
    @InlineData(`u8"A"`, `b"B"`, 22, 26)
    @InlineData(`u8"A"`, `u8"B"`, 22, 27)
    @InlineData(`(u8"A")`, `u8"B"`, 24, 29)
    func AdjacentLiteralDiagnosticsDoNotSuggestUnsupportedConcatenation(
        first string,
        second string,
        column int32,
        endColumn int32
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(
            "package Utf8Adjacency\nfunc Main() {\n    let value = " + first + second + "\n}",
            "Utf8Adjacency",
            true
        )
        Assert.NotEqual(0, code)
        Assert.Contains("error GS0632:", output, StringComparison.Ordinal)
        Assert.Contains(
            ".gs(3," + column.ToString() + ",3," + endColumn.ToString() + ")",
            output,
            StringComparison.Ordinal
        )
        Assert.Contains(
            "Adjacent literals are not concatenated; separate the expressions.",
            output,
            StringComparison.Ordinal
        )
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "Utf8Adjacency.dll")))
        let separated = fixture.Compile(
            "package Utf8Separated\nimport System\nfunc Main() {\n    let first = " +
                first +
                "\n    let second = " +
                second +
                "\n    Console.WriteLine(first.Length)\n    Console.WriteLine(second.Length)\n}",
            "Utf8Separated",
            true
        )
        Assert.Equal("1\n1\n", fixture.Run(separated))
    }

    @Theory
    @InlineData("let a = u8\"A\"\nlet value = a + u8\"B\"", "GS0129", 4)
    @InlineData(`let value = cast[readonly span[byte]](u8"A") + u8"B"`, "GS0129", 3)
    @InlineData(`let value = (if true { u8"A" } else { u8"B" }) + u8"C"`, "GS0129", 3)
    @InlineData(`let value = u8"A" + "B"`, "GS0129", 3)
    @InlineData(`let value = u8"A" + b"B"`, "GS0129", 3)
    @InlineData(`var value span[byte] = u8"A"`, "GS0155", 3)
    @InlineData(`let value []byte = u8"A"`, "GS0155", 3)
    @InlineData(`let value string = u8"A"`, "GS0155", 3)
    @InlineData(`let value bytestring = u8"A"`, "GS0155", 3)
    @InlineData(`const value = u8"A"`, "GS0632", 3)
    @InlineData(`const value = (if true { u8"A" } else { u8"B" })`, "GS0632", 3)
    @InlineData("let span = u8\"A\"\nconst value = span", "GS0632", 4)
    @InlineData(`const value = default(readonly span[byte])`, "GS0632", 3)
    @InlineData(`let value = u8"A"u8"B"`, "GS0632", 3)
    @InlineData(`let value = (u8"A")u8"B"`, "GS0632", 3)
    @InlineData(`let value = "A"u8"B"`, "GS0632", 3)
    @InlineData(`u8"A"[0] = 66`, "GS0226", 3)
    @InlineData("let value = u8`A`", "GS0632", 3)
    @InlineData("let value = u8\"\"\"A\"\"\"", "GS0632", 3)
    @InlineData("let value = u8\"A\nB\"", "GS0003", 3)
    func RejectedNeighborsDoNotAcquireNewConversionsOrConstantSemantics(
        statement string,
        diagnostic string,
        line int32
    ) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (code, output) = fixture.TryCompile(
            "package Utf8Neighbor\nfunc Main() {\n" + statement + "\n}",
            "Utf8Neighbor",
            true
        )
        Assert.NotEqual(0, code)
        Assert.Contains("error " + diagnostic + ":", output, StringComparison.Ordinal)
        Assert.Contains(".gs(" + line.ToString() + ",", output, StringComparison.Ordinal)
        Assert.DoesNotContain("Variable 'u8' doesn't exist.", output, StringComparison.Ordinal)
        Assert.DoesNotContain("GS9998", output, StringComparison.Ordinal)
    }
}
