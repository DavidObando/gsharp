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
 public static class Use {
   public static string Take(COpts? o) => "ok";
   public static string Name(object o) => o.GetType().Name;
 }
}`
    }
}
