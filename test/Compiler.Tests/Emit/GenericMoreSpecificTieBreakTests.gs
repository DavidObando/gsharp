// <copyright file="GenericMoreSpecificTieBreakTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler
import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Symbols
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Text
import Xunit

/// Issue #6771: imported overload ranking regressions. C# §12.6.4.3 breaks a
/// tie between identical substituted parameter types with the more specific
/// declaration (`AddSingleton<T>(Func<IServiceProvider, T>)` beats
/// `AddSingleton<T>(T)`), betterness ignores reference nullability, a hiding
/// `new` member wins over the hidden one, and one framework method that
/// surfaces from a reference contract and its runtime implementation is one
/// candidate.
@Collection("GenericMoreSpecificTieBreakConsole")
open class GenericMoreSpecificTieBreakTests {
    @Fact
    func AddSingletonShape_PrefersTheMoreSpecificDeclaration() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System
import Probe
let services = Services()
Console.WriteLine(services.AddSingleton(sp -> Gate("lambda")))
Console.WriteLine(services.AddSingleton((sp IServiceProvider) -> Gate(Describe[Gate]())))
let factory Func[IServiceProvider, Gate] = sp -> Gate("typed")
Console.WriteLine(services.AddSingleton(factory))
Console.WriteLine(services.AddSingleton(Gate("instance")))
Console.WriteLine(Add(factory))
Console.WriteLine(Add(Gate("instance")))
func Add[T](f Func[IServiceProvider, T]) string -> "source-factory"
func Add[T](x T) string -> "source-instance"
func Describe[T]() string -> typeof(T).Name
class Gate {
    prop Name string
    init(name string) {
        Name = name
    }
}
`)
            Assert.True(exit == 0, "$mode: $log")
            IlVerifier.Verify(fixture.OutputPath, []string{fixture.ContractPath})
            Assert.Equal(
                Encoding.UTF8.GetBytes("factory\nfactory\nfactory\ninstance\nsource-factory\nsource-instance\n"),
                fixture.Run()
            )
        }
    }

    @Fact
    func NullableAnnotatedAndHidingOverloads_RankAsInCSharp() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System
import Probe
Console.WriteLine(Doc.Id(SSym()))
let t TSym = SSym()
Console.WriteLine(Doc.Id(t))
Console.WriteLine(Doc.Id(Sym()))
Console.WriteLine(Use.Take(COpts().With([]string{"a"})))
Console.WriteLine(Use.Name(COpts().With([]string{"a"})))
`)
            Assert.True(exit == 0, "$mode: $log")
            IlVerifier.Verify(fixture.OutputPath, []string{fixture.ContractPath})
            Assert.Equal(Encoding.UTF8.GetBytes("tsym\ntsym\nsym\nok\nCOpts\n"), fixture.Run())
        }
    }

    @Fact
    func FrameworkContractAndImplementationCopies_AreOneCandidate() {
        let refDir = Path.GetDirectoryName(
            ReferenceClosure
                .RefPackAssemblies()
                .First((path string) -> Path.GetFileName(path) == "System.Xml.XDocument.dll")
        )!!
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System
import System.Linq
import System.Xml.Linq
let doc = XDocument.Parse("<a><b><c>1</c><d>2</d></b></a>")
let values = doc.Descendants("b").Elements().ToDictionary((e XElement) -> e.Name.LocalName, (e XElement) -> e.Value)
Console.WriteLine(values.Count)
`, []string{Path.Combine(refDir, "System.Xml.Linq.dll"), Path.Combine(refDir, "System.Xml.XDocument.dll")})
            Assert.True(exit == 0, "$mode: $log")
        }
    }

    /// C# §12.6.4.7 compares declarations structurally: each walked kind
    /// (constructed generic through a nullable wrapper, array, slice, tuple,
    /// nullable value type, function type) picks the more specific overload,
    /// and a tuple whose elements disagree compares as neither, so the next
    /// parameter decides (Roslyn picks `c2`).
    @Fact
    func StructuralSpecificity_PicksTheMoreSpecificDeclaration() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System
import System.Collections.Generic
import Probe
Console.WriteLine(Spec.G(List[int32]()))
Console.WriteLine(Spec.R([][]int32{}))
Console.WriteLine(Spec.U((1, 2)))
let n int32? = 1
Console.WriteLine(Spec.N(n))
let f Func[int32, int32] = x -> x
Console.WriteLine(Spec.F(f))
Console.WriteLine(Spec.C((1, 1), 1))
Console.WriteLine(Spec.L(List[int32](), 1))
Console.WriteLine(G(List[int32]()))
Console.WriteLine(R([][]int32{}))
Console.WriteLine(U((1, 2)))
Console.WriteLine(F((x int32) -> x))
Console.WriteLine(C((1, 1), 1))
Console.WriteLine(L(List[int32](), 1))
Console.WriteLine(Spec.X((1, 2, 3, 4, 5, 6, 7, 8), 1))
Console.WriteLine(Spec.R1((1, 2, 3, 4, 5, 6, 7, 8, 9), 1))
Console.WriteLine(Spec.R2((1, 2, 3, 4, 5, 6, 7, 8), 1))
Console.WriteLine(X((1, 2, 3, 4, 5, 6, 7, 8), 1))
Console.WriteLine(MQ(map[string, int32]{}, 1))
Console.WriteLine(FX(f))
func G[T](x List[T]?) string -> "generic"
func G[T](x T) string -> "T"
func R[T](x [][]T) string -> "slice2"
func R[T](x []T) string -> "slice1"
func U[T](x (T, int32)) string -> "tuple-int"
func U[T](x (T, T)) string -> "tuple-T"
func F[T](f func(T) int32) string -> "func-int"
func F[T](f func(T) T) string -> "func-T"
func C[T](a (T, int32), b T) string -> "c1"
func C[T](a (int32, T), b int32) string -> "c2"
func L[T](a List[T], b T) string -> "l1"
func L[T](a List[int32], b T) string -> "l2"
func X[T](a (int32, int32, int32, int32, int32, int32, int32, int32), b T) string -> "x-int"
func X[T](a (T, int32, int32, int32, int32, int32, int32, int32), b T) string -> "x-T"
func MQ[T](a map[string, int32], b T) string -> "mq-int"
func MQ[T](a map[string, T], b T) string -> "mq-T"
func FX[T](f Func[T, int32]) string -> "fx-int"
func FX[T](f func(T) T) string -> "fx-T"
`)
            Assert.True(exit == 0, "$mode: $log")
            IlVerifier.Verify(fixture.OutputPath, []string{fixture.ContractPath})
            Assert.Equal(
                Encoding.UTF8.GetBytes(
                    "generic\narray2\ntuple-int\nnullable\nfunc-int\nc2\nl2\ngeneric\nslice2\ntuple-int\nfunc-int\nc2\nl2\nx-int\nr-closed\nr-closed\nx-int\nmq-int\nfx-int\n"
                ),
                fixture.Run()
            )
        }
    }

    /// Issue #6854: ADR-0088's constraint tie-break still ranks candidates with the
    /// same open signature, such as same-named extensions from two classes that
    /// differ only in `where T : struct`.
    /// Issue #6852: candidates with identical argument targets break the tie in
    /// Roslyn's order. One that needs no default argument beats one that does,
    /// even when it is generic (`O2`). A normal form beats an expanded form
    /// first (`E`, `F`). The non-generic rule applies only when both default the
    /// same number of parameters (`X`, `V`). Each expected line is the C# (Roslyn,
    /// net10.0) output for the same calls.
    @Fact
    func TiedTargets_RankDefaultArgumentsInCSharpOrder() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System
import Probe
Console.WriteLine(Defaults.O2(1))
Console.WriteLine(Defaults.E(1))
Console.WriteLine(Defaults.F(1))
Console.WriteLine(Defaults.H(1))
Console.WriteLine(Defaults.X(1))
Console.WriteLine(Defaults.Z(1, 2, 3))
Console.WriteLine(Defaults.V(1))
Console.WriteLine(O2(1))
Console.WriteLine(E(1))
Console.WriteLine(F(1))
Console.WriteLine(H(1))
Console.WriteLine(X(1))
Console.WriteLine(Z(1, 2, 3))
Console.WriteLine(V(1))
func O2[T](a T) string -> "O2 generic"
func O2(a int32, b int32 = 0) string -> "O2 int"
func E(a int32, r ...int32) string -> "E params"
func E(a int32, b int32 = 0) string -> "E default"
func F[T](a T, r ...int32) string -> "F generic params"
func F(a int32, b int32 = 0) string -> "F default"
func H(a int32) string -> "H exact"
func H(a int32, b int32 = 0, c int32 = 0) string -> "H two defaults"
func X[T](a T) string -> "X generic"
func X(a int32, r ...int32) string -> "X params"
func Z(a int32, b int32 = 0, r ...int32) string -> "Z default+params"
func Z(a int32, r ...int32) string -> "Z params"
func V[T](a T, b int32 = 0) string -> "V generic"
func V(a int32, b int32 = 0) string -> "V int"
`)
            Assert.True(exit == 0, "$mode: $log")
            IlVerifier.Verify(fixture.OutputPath, []string{fixture.ContractPath})
            let expected = "O2 generic\nE default\nF default\nH exact\nX params\nZ default+params\nV int\n"
            Assert.Equal(Encoding.UTF8.GetBytes(expected + expected), fixture.Run())
        }
    }

    /// Issue #6852: when both candidates use default arguments but default a
    /// different number of parameters, C# applies no further tie-break
    /// (CS0121), so the call stays ambiguous instead of picking the non-generic
    /// or the one with fewer defaults.
    @Theory
    @InlineData("import Probe", "Defaults.W(1)")
    @InlineData("import Probe", "Defaults.M(1)")
    @InlineData("", "W(1)")
    @InlineData("", "M(1)")
    func TiedTargets_DifferentDefaultedParameters_StayAmbiguous(header string, call string) {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System
` + header + `
Console.WriteLine(` + call + `)
func W[T](a T, b int32 = 0) string -> "W generic"
func W(a int32, b int32 = 0, c int32 = 0) string -> "W int"
func M(a int32, b int32 = 0) string -> "M one"
func M(a int32, b int32 = 0, c int32 = 0) string -> "M two"
`)
            Assert.True(exit != 0, "$mode: expected ambiguity for $call")
            Assert.Contains("GS0160", log)
        }
    }

    @Fact
    func SameOpenSignature_StillRanksByConstraint() {
        using let fixture = Fixture()
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System
import Probe
Console.WriteLine([]int32{1}.Pick())
Console.WriteLine([]string{"s"}.Pick())
`)
            Assert.True(exit == 0, "$mode: $log")
            Assert.Equal(Encoding.UTF8.GetBytes("struct\nnone\n"), fixture.Run())
        }
    }

    /// Components that favour opposite overloads leave the call ambiguous, as
    /// in C# (CS0121): reference-nullable wrappers don't expose erased
    /// arguments, slices and arrays compare their element types whatever symbol
    /// represents them, and a `where T: struct` `T?` stays `Nullable<T>`. Source
    /// cases compile with gsc's default references because #6801 separates
    /// nested source generics against explicit references before any
    /// tie-break runs.
    @Theory
    @InlineData("import Probe", "Spec.A(List[List[int32]](), List[int32]())", "GS0160")
    @InlineData("import Probe", "Spec.B([][]string{}, \"s\")", "GS0160")
    @InlineData("import Probe", "Spec.P(n, 2, 3)", "GS0160")
    @InlineData("import Probe", "Spec.M([]int32{}, 1)", "GS0160")
    @InlineData("", "A(List[List[int32]](), List[int32]())", "GS0160")
    @InlineData("", "P(n, 2, 3)", "GS0160")
    @InlineData("", "M([]int32{}, 1)", "GS0160")
    @InlineData("", "B([][]string{}, \"s\")", "GS0160")
    @InlineData("import Probe", "Spec.T1((1, 2, 3, 4, 5, 6, 7, 8, 9), 1)", "GS0160")
    @InlineData("import Probe", "Spec.T2[int32]((1, 2, 3, 4, 5, 6, 7, 8), 1)", "GS0160")
    @InlineData("import Probe", "Spec.R3[(int32, int32), int32]((1, 2, 3, 4, 5, 6, 7, 8, 9), 1)", "GS0160")
    @InlineData("import Probe", "Spec.R4[(int32, int32), int32]((1, 2, 3, 4, 5, 6, 7, 8, 9), 1)", "GS0160")
    @InlineData("import Probe", "Spec.Q[int32]([]int32{}, 1)", "GS0160")
    @InlineData("", "T1((1, 2, 3, 4, 5, 6, 7, 8, 9), 1)", "GS0160")
    @InlineData("", "T2[int32]((1, 2, 3, 4, 5, 6, 7, 8), 1)", "GS0160")
    @InlineData("", "FN((x int32) -> x, 1)", "GS0160")
    @InlineData("", "MP[int32](map[string, int32]{}, 1)", "GS0160")
    @InlineData("", "SQ[int32]([]int32{}, 1)", "GS0160")
    @InlineData("", "CH[int32](chan[int32](1), 1)", "GS0160")
    func DisagreeingComponents_StayAmbiguous(header string, call string, code string) {
        using let fixture = Fixture()
        let references = if header.Length == 0 { Enumerable.Empty[string]() } else { nil }
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let metadata = MetadataModel.Override(mode)
            let (exit, log) = fixture.Compile(`import System
import System.Collections.Generic
` + header + `
let n int32? = 1
Console.WriteLine(` + call + `)
func A[T, U](a List[T]?, b List[U]) string -> "a1"
func A[T, U](a List[List[T]]?, b U) string -> "a2"
func B[T](a []T, b string) string -> "b1"
func B[T](a [][]T, b T) string -> "b2"
func P[T struct, U](a T?, b U, c T) string -> "p1"
func P[T struct, U](a U, b int32, c T) string -> "p2"
func M[T](a []int32, b T) string -> "m1"
func M[T](a []T, b int32) string -> "m2"
func T1[T](a (int32, int32, int32, int32, int32, int32, int32, T, int32), b T) string -> "t1a"
func T1[T](a (T, int32, int32, int32, int32, int32, int32, int32, T), b int32) string -> "t1b"
func T2[T](a (int32, int32, int32, int32, int32, int32, int32, int32), b T) string -> "t2a"
func T2[T](a (T, int32, int32, int32, int32, int32, int32, int32), b int32) string -> "t2b"
func FN[T](f Func[T, int32], x T) string -> "fn1"
func FN[T](f func(T) T, x int32) string -> "fn2"
func MP[T](a map[string, int32], b T) string -> "mp1"
func MP[T](a map[string, T], b int32) string -> "mp2"
func SQ[T](a sequence[int32], b T) string -> "sq1"
func SQ[T](a sequence[T], b int32) string -> "sq2"
func CH[T](a chan[int32], b T) string -> "ch1"
func CH[T](a chan[T], b int32) string -> "ch2"
`, references)
            Assert.True(exit != 0, "$mode: expected ambiguity for $call")
            Assert.Contains(code, log)
        }
    }

    private class Fixture : IDisposable {
        private let root string
        prop ContractPath string
        prop OutputPath string

        init() {
            root = Path.Combine(AppContext.BaseDirectory, "more-specific-" + Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(root)
            ContractPath = Path.Combine(root, "Probe.dll")
            OutputPath = Path.Combine(root, "App.dll")
            let references = TrustedPlatformAssemblies().Select(
                (path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))
            )
            let compilation = CSharpCompilation.Create(
                "Probe",
                []SyntaxTree{CSharpSyntaxTree.ParseText(ContractSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let result = compilation.Emit(ContractPath)
            Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
        }

        func Compile(source string, references IEnumerable[string]? = nil)(int32, string) {
            let sourcePath = Path.Combine(root, "App.gs")
            File.WriteAllText(sourcePath, source)
            let args = List[string]{
                "/out:" + OutputPath,
                "/assemblyname:App",
                "/target:exe",
                "/targetframework:net10.0"
            }
            if references != nil {
                args.AddRange(references.Select((path string) -> "/reference:" + path))
            } else {
                args.Add("/reference:" + ContractPath)
                args.AddRange(TrustedPlatformAssemblies().Select((path string) -> "/reference:" + path))
            }
            args.Add(sourcePath)
            using let stdout = StringWriter()
            using let stderr = StringWriter()
            let previousOut = Console.Out
            let previousError = Console.Error
            Console.SetOut(stdout)
            Console.SetError(stderr)
            var exit int32
            try {
                exit = Program.Main(args.ToArray())
            } finally {
                Console.SetOut(previousOut)
                Console.SetError(previousError)
            }
            return (exit, stdout.ToString() + stderr.ToString())
        }

        func Run() []uint8 {
            File.WriteAllText(Path.ChangeExtension(OutputPath, "runtimeconfig.json"), `{
  "runtimeOptions": { "tfm": "net10.0", "framework": { "name": "Microsoft.NETCore.App", "version": "10.0.0" } }
}`)
            let info = ProcessStartInfo("dotnet"){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            }
            info.ArgumentList.Add("exec")
            info.ArgumentList.Add(OutputPath)
            using let process = Process.Start(info)!!
            let output = process.StandardOutput.ReadToEnd()
            let error = process.StandardError.ReadToEnd()
            process.WaitForExit()
            Assert.True(process.ExitCode == 0, error)
            return Encoding.UTF8.GetBytes(output.Replace("\r\n", "\n"))
        }

        func Dispose() {
            Directory.Delete(root, recursive: true)
        }
    }

    @CollectionDefinition("GenericMoreSpecificTieBreakConsole", DisableParallelization = true)
    class ConsoleCollection { }

    shared {
        private func TrustedPlatformAssemblies() IEnumerable[string] {
            let tpa = AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string
            return if string.IsNullOrEmpty(tpa) {
                Enumerable.Empty[string]()
            } else {
                tpa.Split(Path.PathSeparator).Where(File.Exists)
            }
        }

        private const ContractSource string = `using System;
namespace Probe {
 public interface IServiceCollection { }
 public sealed class Services : IServiceCollection { }
 public static class ServiceCollectionExtensions {
   public static string AddSingleton<TService>(this IServiceCollection services, Func<IServiceProvider, TService> factory) where TService : class => "factory";
   public static string AddSingleton<TService>(this IServiceCollection services, TService instance) where TService : class => "instance";
 }
 public class Sym {}
 public class TSym : Sym {}
 public sealed class SSym : TSym {}
 public static class Doc {
   public static string Id(Sym s) => "sym";
   public static string Id(TSym? t) => "tsym";
 }
 public class Opts { public Opts With(System.Collections.Generic.IEnumerable<string> xs) => this; }
 public sealed class COpts : Opts { public new COpts With(System.Collections.Generic.IEnumerable<string>? xs) => this; }
 public static class Defaults {
  public static string O2<T>(T a) => "O2 generic";
  public static string O2(int a, int b = 0) => "O2 int";
  public static string E(int a, params int[] r) => "E params";
  public static string E(int a, int b = 0) => "E default";
  public static string F<T>(T a, params int[] r) => "F generic params";
  public static string F(int a, int b = 0) => "F default";
  public static string H(int a) => "H exact";
  public static string H(int a, int b = 0, int c = 0) => "H two defaults";
  public static string X<T>(T a) => "X generic";
  public static string X(int a, params int[] r) => "X params";
  public static string Z(int a, int b = 0, params int[] r) => "Z default+params";
  public static string Z(int a, params int[] r) => "Z params";
  public static string V<T>(T a, int b = 0) => "V generic";
  public static string V(int a, int b = 0) => "V int";
  public static string W<T>(T a, int b = 0) => "W generic";
  public static string W(int a, int b = 0, int c = 0) => "W int";
  public static string M(int a, int b = 0) => "M one";
  public static string M(int a, int b = 0, int c = 0) => "M two";
}
public static class Spec {
   public static string A<T, U>(System.Collections.Generic.List<T>? a, System.Collections.Generic.List<U> b) => "a1";
   public static string A<T, U>(System.Collections.Generic.List<System.Collections.Generic.List<T>>? a, U b) => "a2";
   public static string B<T>(T[] a, string b) => "b1";
   public static string B<T>(T[][] a, T b) => "b2";
   public static string C<T>((T, int) a, T b) => "c1";
   public static string C<T>((int, T) a, int b) => "c2";
   public static string G<T>(System.Collections.Generic.List<T>? x) => "generic";
   public static string G<T>(T x) => "T";
   public static string R<T>(T[][] x) => "array2";
   public static string R<T>(T[] x) => "array1";
   public static string U<T>((T, int) x) => "tuple-int";
   public static string U<T>((T, T) x) => "tuple-T";
   public static string N<T>(T? x) where T : struct => "nullable";
   public static string N<T>(T x) => "T";
   public static string F<T>(Func<T, int> f) => "func-int";
   public static string F<T>(Func<T, T> f) => "func-T";
   public static string P<T, U>(T? a, U b, T c) where T : struct => "p1";
   public static string P<T, U>(U a, int b, T c) where T : struct => "p2";
   public static string M<T>(int[] a, T b) => "m1";
   public static string M<T>(T[] a, int b) => "m2";
   public static string L<T>(System.Collections.Generic.List<T> a, T b) => "l1";
   public static string L<T>(System.Collections.Generic.List<int> a, T b) => "l2";
   public static string T1<T>((int, int, int, int, int, int, int, T, int) a, T b) => "t1a";
   public static string T1<T>((T, int, int, int, int, int, int, int, T) a, int b) => "t1b";
   public static string T2<T>((int, int, int, int, int, int, int, int) a, T b) => "t2a";
   public static string T2<T>((T, int, int, int, int, int, int, int) a, int b) => "t2b";
   public static string X<T>((int, int, int, int, int, int, int, int) a, T b) => "x-int";
   public static string X<T>((T, int, int, int, int, int, int, int) a, T b) => "x-T";
   public static string R1<T, TRest>(ValueTuple<int, int, int, int, int, int, int, TRest> a, T b) where TRest : struct => "r-open";
   public static string R1<T>(ValueTuple<int, int, int, int, int, int, int, ValueTuple<int, int>> a, T b) => "r-closed";
   public static string R2<T, TRest>(ValueTuple<int, int, int, int, int, int, int, TRest> a, T b) where TRest : struct => "r-open";
   public static string R2<T>(ValueTuple<int, int, int, int, int, int, int, ValueTuple<int>> a, T b) => "r-closed";
   public static string R3<T, U>(ValueTuple<int, int, int, int, int, int, int, T> a, int b) where T : struct => "r-open";
   public static string R3<T, U>(ValueTuple<int, int, int, int, int, int, int, ValueTuple<int, int>> a, U b) where T : struct => "r-closed";
   public static string R4<T, U>(ValueTuple<int, int, int, int, int, int, int, T> a, int b) where T : struct => "r-open";
   public static string R4<T, U>(ValueTuple<int, int, int, int, int, int, int, ValueTuple<int, int>> a, U b) => "r-closed";
   public static string Q<T>(System.Collections.Generic.IEnumerable<int> a, T b) => "qa";
   public static string Q<T>(System.Collections.Generic.IEnumerable<T> a, int b) => "qb";
 }
 public static class StructSequenceExtensions {
   public static string Pick<T>(this System.Collections.Generic.IEnumerable<T> s) where T : struct => "struct";
 }
 public static class AnySequenceExtensions {
   public static string Pick<T>(this System.Collections.Generic.IEnumerable<T> s) => "none";
 }
 public static class Use {
   public static string Take(COpts? o) => "ok";
   public static string Name(object o) => o.GetType().Name;
 }
}`
    }
}
