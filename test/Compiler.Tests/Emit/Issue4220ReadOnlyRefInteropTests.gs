// <copyright file="Issue4220ReadOnlyRefInteropTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import System
import System.IO
import System.Linq
import System.Reflection
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Xunit
import GSharp.Compiler
import GSharp.Compiler.Tests

open class Issue4220ReadOnlyRefInteropTests : IDisposable {
    private let workspace string = Path.Combine(
        AppContext.BaseDirectory,
        "issue4220-artifacts",
        Guid.NewGuid().ToString("N")
    )

    @Fact
    func CapturingOverloadedLocalRefReturn_StillRequiresDirectCall() {
        let directory = NewDirectory()
        let imported = CompileCSharp(Imported, directory, "Imported")
        let result = Issue4220ReadOnlyRefInteropTests.CompileResult(`package Consumer
import Imported
func Run() {
    var data = []int32{41}
    let first = func(ref value int32) ref readonly int32 { return ref second(ref value, 0) }
    let first = func(ref value int32, index int32) ref readonly int32 { return ref data[index] }
    let second = func(ref value int32, index int32) ref readonly int32 { return ref first(ref value, index) }
    let callback Reader = first
}`, directory, "Consumer", imported)
        Assert.NotEqual(0, result.ExitCode)
        Assert.Contains("error GS0588", result.Diagnostics, StringComparison.Ordinal)
        Assert.DoesNotContain("error GS9998", result.Diagnostics, StringComparison.Ordinal)
    }

    @Fact
    func EmittedContractsMatchRoslyn_AndCSharpRetainsLiveAliases() {
        let directory = NewDirectory()
        let library = Compile(Source, directory, "Parity")
        let roslyn = CompileCSharp(Imported, directory, "Imported")
        let assemblies = EmittedFixture.LoadTogether(library, roslyn)
        let source = assemblies[0].GetType("Parity.Source")!!
        let control = assemblies[1].GetType("Imported.Source")!!.GetMethod("View")!!
        Assert.Equal(
            control.ReturnParameter.GetRequiredCustomModifiers().Select((t Type) -> t.FullName),
            assemblies[1]
                .GetType("Imported.Reader")!!
                .GetMethod("Invoke")!!
                .ReturnParameter
                .GetRequiredCustomModifiers()
                .Select((t Type) -> t.FullName)
        )
        // ILVerify rejects incoming byref forwarders from Roslyn too. Compare
        // their complete IL; heap-backed producers and consumers verify below.
        Assert.Equal(
            control.GetMethodBody()!!.GetILAsByteArray(),
            source.GetMethod("View")!!.GetMethodBody()!!.GetILAsByteArray()
        )
        Assert.Equal(
            assemblies[1].GetType("Imported.Source")!!.GetMethod("Read")!!.GetMethodBody()!!.GetILAsByteArray(),
            source.GetMethod("Generic")!!.GetMethodBody()!!.GetILAsByteArray()
        )
        for method in[]MethodInfo{
            source.GetMethod("View")!!,
            source.GetMethod("Generic")!!,
            source.GetProperty("Property")!!.GetMethod!!,
            source.GetProperty("Item")!!.GetMethod!!,
            assemblies[0].GetType("Parity.IView`1")!!.GetMethod("View")!!
        } {
            Assert.True(method.ReturnType.IsByRef)
            Assert.Equal(
                control.ReturnParameter.GetRequiredCustomModifiers().Select((t Type) -> t.FullName),
                method.ReturnParameter.GetRequiredCustomModifiers().Select((t Type) -> t.FullName)
            )
            Assert.Contains(
                method.ReturnParameter.GetCustomAttributesData(),
                (a CustomAttributeData) -> a
                    .AttributeType
                    .FullName == "System.Runtime.CompilerServices.IsReadOnlyAttribute"
            )
        }
        Assert.Equal(
            assemblies[1]
                .GetType("Imported.Source")!!
                .GetProperty("Property")!!
                .GetRequiredCustomModifiers()
                .Select((t Type) -> t.FullName),
            source.GetProperty("Property")!!.GetRequiredCustomModifiers().Select((t Type) -> t.FullName)
        )
        let driver = CompileCSharp(`public static class Driver {
    public static int Run() {
        var source = new Parity.Source();
        ref readonly int property = ref source.Property;
        ref readonly int index = ref source[1];
        int input = 10;
        Parity.IView<int> contract = source;
        ref readonly int method = ref contract.View(ref input);
        Imported.Reader reader = source.View;
        ref readonly int viaDelegate = ref reader(ref input);
        string text = "old";
        ref readonly string generic = ref Parity.Source.Generic(ref text);
        source.Set(42); input = 42; text = "new";
        return property + index + method + viaDelegate + (generic == "new" ? 1 : 0);
    }
}`, directory, "Driver", library, roslyn)
        Assert.Equal(
            169,
            EmittedFixture
                .LoadTogether(library, roslyn, driver)[2]
                .GetType("Driver")!!
                .GetMethod("Run")!!
                .Invoke(nil, nil)
        )
        let rejected = CreateCSharp(`class Bad {
    void Run() {
        var source = new Parity.Source();
        source.Property = 1;
        ref int alias = ref source[0];
        Imported.Writer write = source.View;
    }
}`, "Bad", library, roslyn).GetDiagnostics()
        Assert.Contains(rejected, (d Diagnostic) -> d.Id == "CS8331")
        Assert.Contains(rejected, (d Diagnostic) -> d.Id == "CS8329")
        Assert.Contains(rejected, (d Diagnostic) -> d.Id == "CS8189")
    }

    @Fact
    func ImportedValueReadsAndStructCallsPreserveReadOnlyStorage() {
        let directory = NewDirectory()
        let imported = CompileCSharp(Imported, directory, "Imported")
        let library = Compile(`package Consumer
import Imported
public class Driver {
    shared {
        public func Run() int32 {
            let source = Source()
            var first = source.Property
            source.Set(42)
            let counters = Counters()
            counters.View.Bump()
            return first + source.Property + counters.Read() + counters.View.Read()
        }
    }
}`, directory, "Consumer", imported)
        IlVerifier.Verify(library, []string{imported})
        Assert.Equal(
            136,
            EmittedFixture
                .LoadTogether(imported, library)[1]
                .GetType("Consumer.Driver")!!
                .GetMethod("Run")!!
                .Invoke(nil, nil)
        )
    }

    @Fact
    func ImportedRefFieldsKeepAliasIdentityAndEvaluateTheReceiverOnce() {
        let directory = NewDirectory()
        let imported = CompileCSharp(RefFields, directory, "Imported")
        let library = Compile(`package Consumer
import Imported
public class Driver {
    shared {
        public func Run() int32 {
            var cell = Cell{}
            let b = Box(&cell)
            let copy = b.F
            b.F.Value = 5
            b.W.Bump()
            let afterWritableCall = cell.Value
            b.R.Bump()
            let afterReadonlyCall = cell.Value
            b.W[2] = 12
            let ref nested = b.F.Value
            nested += 2
            let ref readonly view = b.Q
            var n = 7
            let g = Box[int32](&n)
            g.F = 10
            g.W += 2
            let previous = g.F++
            Calls.Add(ref g.W, 3)
            Calls.Add(&g.F, 4)
            let afterCalls = n
            let ref alias = g.W
            alias = 25
            var calls = 0
            Calls.Create(&n, &calls).F += 2
            let initialized = Box[int32](&n){F = 29}
            return copy.Value + view.Value + previous + 100 * g.R + g.Q + calls + initialized.F +
                100000 * afterWritableCall + 10000 * afterReadonlyCall + 1000 * afterCalls
        }
    }
}`, directory, "Consumer", imported)
        IlVerifier.Verify(library, []string{imported})
        Assert.Equal(
            682983,
            EmittedFixture
                .LoadTogether(imported, library)[1]
                .GetType("Consumer.Driver")!!
                .GetMethod("Run")!!
                .Invoke(nil, nil)
        )
    }

    @Theory
    @InlineData("R", "=")
    @InlineData("Q", "+=")
    func ImportedReadOnlyRefFieldRejectsWrite(field string, op string) {
        let directory = NewDirectory()
        let imported = CompileCSharp(RefFields, directory, "Imported")
        let result = Issue4220ReadOnlyRefInteropTests.CompileResult(
            "package Consumer\nimport Imported\nfunc Run() {\n    var n = 0\n    let box = Box[int32](&n)\n    box.$field $op 1\n}",
            directory,
            "Consumer",
            imported
        )
        Assert.NotEqual(0, result.ExitCode)
        Assert.Matches("\\(6,(5|9),6,10\\): error GS0127:", result.Diagnostics)
    }

    @Fact
    func ImportedRefFieldCannotReturnAReferenceToLocalStorage() {
        let directory = NewDirectory()
        let imported = CompileCSharp(RefFields, directory, "Imported")
        let result = Issue4220ReadOnlyRefInteropTests.CompileResult(`package Consumer
import Imported
func Bad() ref int32 {
    var n = 0
    let box = Box[int32](&n)
    let ref alias = box.F
    return ref alias
}`, directory, "Consumer", imported)
        Assert.NotEqual(0, result.ExitCode)
        Assert.Matches("\\(7,16,7,21\\): error GS0254:", result.Diagnostics)
    }

    @Fact
    func ImportedRefFieldReadReportsFieldSymbolAndPointeeType() {
        let directory = NewDirectory()
        let imported = CompileCSharp(RefFields, directory, "Imported")
        let tree = GSharp.Core.CodeAnalysis.Syntax.SyntaxTree.Parse(SourceText.From(`package Consumer
import Imported
func Read(box Box[int32]) int32 { return box.Q }`))
        using let resolver = ReferenceResolver.WithReferences([]string{imported})
        using let compilation = GSharp.Core.CodeAnalysis.Compilation.Compilation(resolver, tree)
        let model = compilation.GetSemanticModel(tree)
        let name = Assert.Single(
            tree.Root.DescendantNodes().OfType[GSharp.Core.CodeAnalysis.Syntax.NameExpressionSyntax](),
            (n GSharp.Core.CodeAnalysis.Syntax.NameExpressionSyntax) -> n.IdentifierToken.ValueText == "Q"
        )
        let field = Assert.IsType[FieldSymbol](model.GetSymbolInfo(name).Symbol)
        Assert.Equal("Q", field.Name)
        Assert.Same(field, model.GetSymbolInfo(name.IdentifierToken).Symbol)
        Assert.Same(TypeSymbol.Int32, model.GetTypeInfo(name).Type)
    }

    @Theory
    @InlineData("Box[int32](&h.Number).F = <-numbers")
    @InlineData("Box[int32](&h.Number).F += <-numbers")
    @InlineData("Box[string?](&h.Text).F ??= <-texts")
    @InlineData("let text = Box[string?](&h.Text).F ??= <-texts")
    @InlineData("Box(&h.Value).F.Value = <-numbers")
    @InlineData("Box(&h.Value).F.Value += <-numbers")
    @InlineData("Box(&h.Value).F[1] = <-numbers")
    @InlineData("Calls.Add(ref Box[int32](&h.Number).F, <-numbers)")
    @InlineData("Calls.IdCell(&h.Value).Value = <-numbers")
    @InlineData("Calls.Add(ref Calls.Id(&h.Number), <-numbers)")
    @InlineData("Box[int32](&h.Number).F, q = 4, await Next()")
    @InlineData("Box[int32](&h.Number).F, q = 4, <-numbers")
    @InlineData("Box(&h.Value).F[<-numbers] += 3")
    @InlineData("Box(&h.Value).F[<-numbers]++")
    @InlineData("Box(&h.Value).F[Receive(numbers)] += 3")
    @InlineData("Box(&h.Value).F[await Next()] += 3")
    @InlineData("Calls.IdCell(&h.Value)[<-numbers] += 3")
    @InlineData("Box[string?](&h.Text).F ??= {\n        select { case <-numbers { } }\n        \"fill\"\n    }")
    @InlineData(
        "Box[int32](&h.Number).F += {\n        var total = 0\n        for n in numbers { total += n }\n        total\n    }"
    )
    func BorrowedAssignmentAndArgumentTargetsRejectSuspension(operation string) {
        let directory = NewDirectory()
        let imported = CompileCSharp(RefFields, directory, "Imported")
        let result = Issue4220ReadOnlyRefInteropTests.CompileResult(`package Consumer
import Imported
import System.Threading.Tasks
func Next() Task[int32] -> Task.FromResult(5)
async func Run(h Holder, numbers chan[int32], texts chan[string?]) {
    var q = 0
    ` + operation + `
}
func Receive(ch chan[int32]) int32 { return <-ch }`, directory, "Consumer", imported)
        Assert.NotEqual(0, result.ExitCode)
        Assert.Matches("\\(7,\\d+,\\d+,\\d+\\): error GS0604:", result.Diagnostics)
        Assert.DoesNotContain("error GS9998", result.Diagnostics, StringComparison.Ordinal)
    }

    @Fact
    func ImportedRefFieldMultiAssignmentWorksBetweenSuspensions() {
        let directory = NewDirectory()
        let imported = CompileCSharp(RefFields, directory, "Imported")
        let program = Compile(`package Consumer
import Imported
import System.Threading.Tasks
public class Driver {
    shared {
        public async func Run() int32 {
            let h = Holder()
            var q = 0
            await Task.Yield()
            if q == 0 {
                let box = Box[int32](&h.Number)
                box.F, q = 4, 3
            }
            await Task.Yield()
            return h.Number * 10 + q
        }
    }
}`, directory, "Consumer", imported)
        IlVerifier.Verify(program, []string{imported})
        let run = EmittedFixture.LoadTogether(imported, program)[1].GetType("Consumer.Driver")!!.GetMethod("Run")!!
        Assert.Equal(43, cast[System.Threading.Tasks.Task[int32]](run.Invoke(nil, nil)!!).GetAwaiter().GetResult())
    }

    @Fact
    func ImportedRefFieldMemberAndIndexerWritesKeepTheirAddressThroughProtectedBlocks() {
        let directory = NewDirectory()
        let imported = CompileCSharp(RefFields, directory, "Imported")
        let library = Compile(`package Consumer
import Imported
public class Driver {
    shared {
        public func Run() int32 {
            let h = Holder()
            let box = Box(&h.Value)
            box.F.Value = {
                var n = 0
                try { n = 6 } finally { n += 0 }
                n
            }
            let updated = (box.F[2] += {
                var n = 0
                lock h { n = 4 }
                n
            })
            let previous = box.F[2]++
            return 100 * updated + 10 * previous + h.Value.Value
        }
    }
}`, directory, "Consumer", imported)
        IlVerifier.Verify(library, []string{imported})
        Assert.Equal(
            1331,
            EmittedFixture
                .LoadTogether(imported, library)[1]
                .GetType("Consumer.Driver")!!
                .GetMethod("Run")!!
                .Invoke(nil, nil)
        )
    }

    @Fact
    func ImportedRefFieldCoalescingPreservesTheTargetAndCallsDelegates() {
        let directory = NewDirectory()
        let imported = CompileCSharp(RefFields, directory, "Imported")
        let source = `package Consumer
import Imported
func Read[T](box Box[T]) T { return box.F }
public class Driver {
    shared {
        public func Run() string {
            let h = Holder()
            let box = Box[string?](&h.Text)
            let first = box.F ??= "abc"
            box.F ??= "unused"
            let callbacks = Box[System.Func[int32, int32]](&h.Callback)
            return "$first:${Read(box)}:${callbacks.F(4)}:${h.Action(5)}"
        }
    }
}`
        let library = Compile(source, directory, "Consumer", imported)
        IlVerifier.Verify(library, []string{imported})
        Assert.Equal(
            "abc:abc:5:6",
            EmittedFixture
                .LoadTogether(imported, library)[1]
                .GetType("Consumer.Driver")!!
                .GetMethod("Run")!!
                .Invoke(nil, nil)
        )

        let tree = GSharp.Core.CodeAnalysis.Syntax.SyntaxTree.Parse(SourceText.From(source))
        using let resolver = ReferenceResolver.WithReferences([]string{imported})
        using let compilation = GSharp.Core.CodeAnalysis.Compilation.Compilation(resolver, tree)
        let model = compilation.GetSemanticModel(tree)
        let names = tree
            .Root
            .DescendantNodes()
            .OfType[GSharp.Core.CodeAnalysis.Syntax.NameExpressionSyntax]()
            .Where((n GSharp.Core.CodeAnalysis.Syntax.NameExpressionSyntax) -> n.IdentifierToken.ValueText == "F")
            .Skip(1)
            .ToArray()
        Assert.Equal(2, names.Length)
        for name in names {
            Assert.Equal("F", Assert.IsType[FieldSymbol](model.GetSymbolInfo(name.IdentifierToken).Symbol).Name)
        }
    }

    @Fact
    func ReadingANullRefFieldThrowsAndPatternsReportOnlyOneDiagnostic() {
        let directory = NewDirectory()
        let imported = CompileCSharp(RefFields, directory, "Imported")
        let library = Compile(`package Consumer
import Imported
public class Driver {
    shared {
        public func Run() int32 {
            let box Box[int32] = default
            return box.F
        }
    }
}`, directory, "Consumer", imported)
        let run = EmittedFixture.LoadTogether(imported, library)[1].GetType("Consumer.Driver")!!.GetMethod("Run")!!
        let failure = Assert.Throws[TargetInvocationException](
            () -> {
                let _ = run.Invoke(nil, nil)
            }
        )
        Assert.IsType[NullReferenceException](failure.InnerException)

        let rejected = Issue4220ReadOnlyRefInteropTests.CompileResult(`package Consumer
import Imported
func Probe(box Box[int32]) bool {
    return box is {F: 5}
}`, directory, "Consumer", imported)
        Assert.NotEqual(0, rejected.ExitCode)
        Assert.Matches("\\(4,20,4,21\\): error GS0604:.*ref field 'F'", rejected.Diagnostics)
        Assert.Equal(1, System.Text.RegularExpressions.Regex.Matches(rejected.Diagnostics, "error GS").Count)
    }

    @Theory
    @InlineData("ref readonly", true)
    @InlineData("ref", false)
    @InlineData("", false)
    func ImportedOverrideInterfaceAndDelegateRequireExactCapability(refKind string, valid bool) {
        let directory = NewDirectory()
        let imported = CompileCSharp(Imported, directory, "Imported")
        for declaration in[]string{
            "public class Derived : Source { public override func View(ref value int32) $refKind int32 { return ${(if refKind.Length > 0 { "ref " } else { "" })}value } }",
            (`public class Derived : Source { var values []int32 = []int32{42}
public override prop Property ` + "$refKind" + ` int32 -> values[0] }`),
            "public class Implementer : IView[int32] { public func View(ref value int32) $refKind int32 { return ${(if refKind.Length > 0 { "ref " } else { "" })}value } }",
            "public class Implementer[T] : IView[T] { public func View(ref value T) $refKind T { return ${(if refKind.Length > 0 { "ref " } else { "" })}value } }",
            (`public class Implementer : IProperty[int32] { var value int32
private prop (IProperty[int32]) Property ` + "$refKind" + ` int32 -> value }`),
            (
                `func View(ref value int32) ` +
                    "$refKind" +
                    ` int32 { return ` +
                    "${(if refKind.Length > 0 { "ref " } else { "" })}" +
                    `value }
func Convert() { let reader Reader = View }`
            )
        } {
            let result = Issue4220ReadOnlyRefInteropTests.CompileResult(`package Consumer
import Imported
` + declaration, directory, "Consumer", imported)
            Assert.True(valid == (result.ExitCode == 0), declaration + Environment.NewLine + result.Diagnostics)
            Assert.DoesNotContain("error GS9998", result.Diagnostics, StringComparison.Ordinal)
            if valid {
                Assert.NotEmpty(EmittedFixture.LoadTogether(imported, result.Path)[1].GetTypes())
            }
        }
    }

    @Fact
    func GSharpConvertsAndInvokesNativeAndImportedReadOnlyMethodGroups() {
        let directory = NewDirectory()
        let imported = CompileCSharp(Imported, directory, "Imported")
        let library = Compile(`package Consumer
import Imported
func View(ref value int32) ref readonly int32 { return ref value }
func Generic[T](ref value T) ref readonly T { return ref value }
class NativeCalls { prop Callback Reader -> Source.Read }
public class Driver {
    shared {
        public func Run() int32 {
            var value = 21
            let native Reader = View
            let external Reader = Source.Read
            let generic GenericReader[int32] = Generic
            let callbacks = Callbacks()
            let local = NativeCalls()
            return Calls.Invoke(native, ref value) + Calls.Invoke(external, ref value) + Calls.InvokeGeneric(generic, ref value) + native(ref value) + external(ref value) + generic(ref value) + callbacks.Callback(ref value) + callbacks.Field(ref value) + local.Callback(ref value)
        }
    }
}`, directory, "Consumer", imported)
        Assert.Equal(
            189,
            EmittedFixture
                .LoadTogether(imported, library)[1]
                .GetType("Consumer.Driver")!!
                .GetMethod("Run")!!
                .Invoke(nil, nil)
        )
    }

    @Theory
    @InlineData("let writer Writer = Source.Read")
    @InlineData("let read = Source.Read\nlet writer Writer = read")
    @InlineData("let read = Source.Read\nlet copy (int32) -> int32 = read")
    @InlineData("let reader Reader = func(ref value int32) int32 { return value }")
    @InlineData("let ref writable = source.Property")
    @InlineData("let ref writable = Source.Read(ref value)")
    @InlineData("Calls.Write(ref source[0])")
    @InlineData("Calls.Fill(out source.Property)")
    @InlineData("Calls.Write(in view)")
    @InlineData("Calls.Fill(in view)")
    @InlineData("counters.View.Value = 1")
    @InlineData("counters.View.Value++")
    @InlineData("Calls.Write(ref counters.View.Value)")
    @InlineData("let ref readonly inner = counters.View\ninner.Value = 1")
    @InlineData("let ref readonly inner = counters.View\ninner.Value++")
    @InlineData("let ref readonly inner = counters.View\ninner.Property = 1")
    @InlineData("let ref readonly inner = counters.View\ninner[0] = 1")
    @InlineData("counters.View[0] = 1")
    @InlineData("counters.View[0]++")
    func ImportedReadOnlyReferencesCannotBeLaundered(operation string) {
        let directory = NewDirectory()
        let imported = CompileCSharp(Imported, directory, "Imported")
        let result = Issue4220ReadOnlyRefInteropTests.CompileResult((`package Consumer
import Imported
func Run() {
    var value = 10
    let ref readonly view = value
    let source = Source()
    let counters = Counters()
    ` + "$operation" + `
}`), directory, "Consumer", imported)
        Assert.NotEqual(0, result.ExitCode)
        Assert.DoesNotContain("error GS9998", result.Diagnostics, StringComparison.Ordinal)
        Assert.DoesNotContain("error GS0005", result.Diagnostics, StringComparison.Ordinal)
    }

    @Fact
    func ImportedAliasesRemainLive_AndReadonlyStructMethodUsesOriginalAddress() {
        let directory = NewDirectory()
        let imported = CompileCSharp(Imported, directory, "Imported")
        let library = Compile(`package Consumer
import Imported
public class Driver {
    shared {
        public func Run() int32 {
            let source = Source()
            let ref readonly alias = source.Property
            source.Set(42)
            let counters = Counters()
            let ref readonly counter = counters.View
            let ref readonly field = counter.Value
            counters.Set(10)
            var immutable = ReadOnlyCounter()
            let ref readonly immutableView = immutable
            return alias + field + (counters.View.Same(in counter) ? 1 : 0) + (immutableView.Same(in immutableView) ? 1 : 0)
        }
    }
}`, directory, "Consumer", imported)
        IlVerifier.Verify(library, []string{imported})
        Assert.Equal(
            54,
            EmittedFixture
                .LoadTogether(imported, library)[1]
                .GetType("Consumer.Driver")!!
                .GetMethod("Run")!!
                .Invoke(nil, nil)
        )
    }

    @Fact
    func GSharpReimportsItsEmittedReadOnlyContracts() {
        let directory = NewDirectory()
        let producer = Compile(Source, directory, "Parity")
        let consumer = Compile(`package Consumer
import Parity
public class Driver {
    shared {
        public func Run() int32 {
            let source = Source()
            let ref readonly view = source.Property
            source.Set(42)
            var value = 42
            return view + source[0] + source.View(ref value)
        }
    }
}`, directory, "Consumer", producer)
        IlVerifier.Verify(consumer, []string{producer})
        Assert.Equal(
            126,
            EmittedFixture
                .LoadTogether(producer, consumer)[1]
                .GetType("Consumer.Driver")!!
                .GetMethod("Run")!!
                .Invoke(nil, nil)
        )
    }

    @Fact
    func HeapBackedReadOnlyContractsPassStrictIlVerification() {
        let directory = NewDirectory()
        let library = Compile(`package Verified
public class Source {
    var values []int32 = []int32{42}
    public prop View ref readonly int32 -> values[0]
    public prop this[i int32] ref readonly int32 -> values[i]
    public func Read() ref readonly int32 { return ref values[0] }
    shared {
        public func Generic[T](values []T) ref readonly T { return ref values[0] }
    }
}`, directory, "Verified")
        IlVerifier.Verify(library)
    }

    @Fact
    func GenericImportedFieldAliasPreservesPointeeAndStorage() {
        let directory = NewDirectory()
        let imported = CompileCSharp(Imported, directory, "Imported")
        let library = Compile(`package Consumer
import Imported
func Alias[T](holder Holder[T]) ref readonly T { return ref holder.Value }
public class Driver {
    shared {
        public func Run() int32 {
            let holder = Holder[int32]()
            let ref readonly view = holder.Value
            holder.Value = 21
            return view + Alias(holder)
        }
    }
}`, directory, "Consumer", imported)
        IlVerifier.Verify(library, []string{imported})
        Assert.Equal(
            42,
            EmittedFixture
                .LoadTogether(imported, library)[1]
                .GetType("Consumer.Driver")!!
                .GetMethod("Run")!!
                .Invoke(nil, nil)
        )
    }

    @Theory
    @InlineData("func Bad(value Counter) ref readonly int32 { return ref value.Value }")
    @InlineData(`func Bad() ref readonly int32 {
var value = Counter()
let ref readonly alias = value.Value
return ref alias
}`)
    func ImportedFieldAliasDoesNotHideStackEscape(source string) {
        let directory = NewDirectory()
        let imported = CompileCSharp(Imported, directory, "Imported")
        let result = Issue4220ReadOnlyRefInteropTests.CompileResult(`package Consumer
import Imported
` + source, directory, "Consumer", imported)
        Assert.NotEqual(0, result.ExitCode)
        Assert.Contains("error GS0254", result.Diagnostics, StringComparison.Ordinal)
        Assert.DoesNotContain("error GS0005", result.Diagnostics, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("Write", "ref", "in view", "GS9009")
    @InlineData("Fill", "out", "in view", "GS9009")
    @InlineData("Write", "ref", "view", "GS9002")
    @InlineData("Fill", "out", "view", "GS9002")
    func ReadOnlyArgumentDiagnosticExplainsMissingWritePermission(
        methodName string,
        refKind string,
        argument string,
        diagnostic string
    ) {
        let directory = NewDirectory()
        let imported = CompileCSharp(Imported, directory, "Imported")
        let result = Issue4220ReadOnlyRefInteropTests.CompileResult((`package Consumer
import Imported
func Run() {
    var value = 10
    let ref readonly view = value
    Calls.` + "$methodName" + `(` + "$argument" + `)
}`), directory, "Consumer", imported)
        Assert.NotEqual(0, result.ExitCode)
        Assert.Contains("error " + diagnostic, result.Diagnostics, StringComparison.Ordinal)
        if diagnostic == "GS9009" {
            Assert.Contains(
                "cannot be passed to a writable '$refKind' parameter",
                result.Diagnostics,
                StringComparison.Ordinal
            )
            Assert.DoesNotContain("GS9002", result.Diagnostics, StringComparison.Ordinal)
        }
    }

    @Fact
    func ReferenceAssemblyGettersPreserveReadOnlyContracts() {
        let directory = NewDirectory()
        let reference = Path.Combine(directory, "Parity.ref.dll")
        let result = Issue4220ReadOnlyRefInteropTests.CompileResult(Source + `
public class Statics {
    shared {
        var value int32 = 10
        public prop Value ref readonly int32 -> value
        public func Set(next int32) { value = next }
    }
}
public class Box[T] {
    public var Value T
    public prop View ref readonly T -> Value
}`, directory, "Parity", Array.Empty[string](), reference)
        Assert.True(result.ExitCode == 0, result.Diagnostics)
        for assemblyPath in[]string{result.Path, reference} {
            let paths = (cast[string](AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!!))
                .Split(Path.PathSeparator)
                .Append(assemblyPath)
            using let metadata = MetadataLoadContext(PathAssemblyResolver(paths))
            let assembly = metadata.LoadFromAssemblyPath(assemblyPath)
            for (typeName, propertyName) in[](string, string){
                ("Parity.Source", "Property"),
                ("Parity.Source", "Item"),
                ("Parity.Statics", "Value"),
                ("Parity.Box`1", "View")
            } {
                let property = assembly.GetType(typeName)!!.GetProperty(propertyName)!!
                Assert.True(property.PropertyType.IsByRef)
                Assert.Contains(
                    property.GetCustomAttributesData(),
                    (a CustomAttributeData) -> a
                        .AttributeType
                        .FullName == "System.Runtime.CompilerServices.IsReadOnlyAttribute"
                )
                Assert.Contains(
                    property.GetMethod!!.ReturnParameter.GetRequiredCustomModifiers(),
                    (t Type) -> t.FullName == "System.Runtime.InteropServices.InAttribute"
                )
                Assert.Contains(
                    property.GetMethod!!.ReturnParameter.GetCustomAttributesData(),
                    (a CustomAttributeData) -> a
                        .AttributeType
                        .FullName == "System.Runtime.CompilerServices.IsReadOnlyAttribute"
                )
            }
        }
        let consumer = CompileCSharp(`public static class Driver {
    public static int Run() {
        var source = new Parity.Source();
        var box = new Parity.Box<int>();
        ref readonly int property = ref source.Property;
        ref readonly int index = ref source[1];
        ref readonly int shared = ref Parity.Statics.Value;
        ref readonly int generic = ref box.View;
        source.Set(42);
        Parity.Statics.Set(42);
        box.Value = 42;
        return property + index + shared + generic;
    }
}`, directory, "RefConsumer", reference)
        Assert.Equal(
            168,
            EmittedFixture
                .LoadTogether(result.Path, consumer)[1]
                .GetType("Driver")!!
                .GetMethod("Run")!!
                .Invoke(nil, nil)
        )
    }

    func Dispose() {
        if Directory.Exists(this.workspace) {
            Directory.Delete(this.workspace, recursive: true)
        }
    }

    private func NewDirectory() string {
        Directory.CreateDirectory(this.workspace)
        return this.workspace
    }

    shared {
        private const RefFields string = `#nullable enable
namespace Imported {
    public struct Cell {
        public int Value;
        public void Bump() => Value++;
        public int this[int i] { readonly get => Value + i; set => Value = value - i; }
    }
    public ref struct Box {
        public ref Cell F;
        public ref readonly Cell R;
        public readonly ref Cell W;
        public readonly ref readonly Cell Q;
        public Box(ref Cell v) { F = ref v; R = ref v; W = ref v; Q = ref v; }
    }
    public ref struct Box<T> {
        public ref T F;
        public ref readonly T R;
        public readonly ref T W;
        public readonly ref readonly T Q;
        public Box(ref T v) { F = ref v; R = ref v; W = ref v; Q = ref v; }
    }
    public static class Calls {
        public static void Add(ref int i, int v) => i += v;
        public static Box<int> Create(ref int i, ref int calls) { calls++; return new(ref i); }
        public static ref int Id(ref int value) => ref value;
        public static ref Cell IdCell(ref Cell value) => ref value;
    }
    public class Holder {
        public int Number;
        public string? Text;
        public Cell Value;
        public System.Func<int, int> Callback = n => n + 1;
        public ref System.Func<int, int> Action => ref Callback;
    }
}`

        private const Source string = `package Parity
public interface IView[T] {
    func View(ref value T) ref readonly T;
}
public class Source : IView[int32] {
    var values []int32 = []int32{10, 20}
    public prop Property ref readonly int32 -> values[0]
    public prop this[i int32] ref readonly int32 -> values[i]
    public func View(ref value int32) ref readonly int32 { return ref value }
    public func Set(next int32) {
        values[0] = next
        values[1] = next
    }
    shared {
        public func Generic[T](ref value T) ref readonly T { return ref value }
    }
}`

        private const Imported string = `#nullable enable
namespace Imported {
    public delegate ref readonly int Reader(ref int value);
    public delegate ref readonly T GenericReader<T>(ref T value);
    public delegate ref int Writer(ref int value);
    public interface IView<T> { ref readonly T View(ref T value); }
    public interface IProperty<T> { ref readonly T Property { get; } }
    public class Holder<T> { public T Value = default!; }
    public class Callbacks {
        public Reader Callback => Source.Read;
        public Reader Field = Source.Read;
    }
    public class Source {
        private int value = 10;
        public virtual ref readonly int Property => ref value;
        public ref readonly int this[int index] => ref value;
        public virtual ref readonly int View(ref int input) => ref input;
        public void Set(int next) { value = next; }
        public static ref readonly int Read(ref int input) => ref input;
    }
    public struct Counter {
        public int Value;
        public int Property { get => Value; set => Value = value; }
        public int this[int index] { get => Value; set => Value = value; }
        public void Bump() { Value++; }
        public readonly int Read() => Value;
        public readonly bool Same(in Counter other) =>
            System.Runtime.CompilerServices.Unsafe.AreSame(
                ref System.Runtime.CompilerServices.Unsafe.AsRef(in this),
                ref System.Runtime.CompilerServices.Unsafe.AsRef(in other));
    }
    public readonly struct ReadOnlyCounter {
        public bool Same(in ReadOnlyCounter other) =>
            System.Runtime.CompilerServices.Unsafe.AreSame(
                ref System.Runtime.CompilerServices.Unsafe.AsRef(in this),
                ref System.Runtime.CompilerServices.Unsafe.AsRef(in other));
    }
    public class Counters {
        private Counter value = new Counter { Value = 42 };
        public ref readonly Counter View => ref value;
        public int Read() => value.Value;
        public void Set(int next) { value.Value = next; }
    }
    public static class Calls {
        public static void Write(ref int value) { value = 1; }
        public static void Fill(out int value) { value = 1; }
        public static int Invoke(Reader reader, ref int value) => reader(ref value);
        public static T InvokeGeneric<T>(GenericReader<T> reader, ref T value) => reader(ref value);
    }
}`

        private func CreateCSharp(
            source string,
            name string,
            references ...string
        ) CSharpCompilation -> CSharpCompilation
            .Create(
                name,
                []SyntaxTree{CSharpSyntaxTree.ParseText(source, CSharpParseOptions(LanguageVersion.CSharp13))},
                (cast[string](AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!!))
                    .Split(Path.PathSeparator)
                    .Concat(references)
                    .Select((p string) -> MetadataReference.CreateFromFile(p)),
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
            )

        private func CompileCSharp(source string, directory string, name string, references ...string) string {
            let path = Path.Combine(directory, name + ".dll")
            let result = CreateCSharp(source, name, references).Emit(path)
            Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
            return path
        }

        private func Compile(source string, directory string, name string, references ...string) string {
            let result = Issue4220ReadOnlyRefInteropTests.CompileResult(source, directory, name, references)
            Assert.True(result.ExitCode == 0, result.Diagnostics)
            return result.Path
        }

        private func CompileResult(source string, directory string, name string, references ...string)(
            ExitCode int32,
            Diagnostics string,
            Path string
        ) -> Issue4220ReadOnlyRefInteropTests.CompileResult(
            source,
            directory,
            name,
            references,
            referenceOutputPath: nil
        )

        private func CompileResult(
            source string,
            directory string,
            name string,
            references []string,
            referenceOutputPath string?
        )(ExitCode int32, Diagnostics string, Path string) {
            let sourcePath = Path.Combine(directory, name + ".gs")
            let path = Path.Combine(directory, name + ".dll")
            File.WriteAllText(sourcePath, source)
            using let output = StringWriter()
            let savedOut = Console.Out
            let savedError = Console.Error
            try {
                Console.SetOut(output)
                Console.SetError(output)
                let code = Program.Main(
                    []string{"/target:library", "/targetframework:net10.0", "/out:" + path, sourcePath}
                        .Concat(
                            if referenceOutputPath == nil {
                                Array.Empty[string]()
                            } else {
                                []string{"/refout:" + referenceOutputPath}
                            }
                        )
                        .Concat(references.Select((r string) -> ("/reference:" + r)))
                        .ToArray()
                )
                return (code, output.ToString(), path)
            } finally {
                Console.SetOut(savedOut)
                Console.SetError(savedError)
            }
        }
    }
}
