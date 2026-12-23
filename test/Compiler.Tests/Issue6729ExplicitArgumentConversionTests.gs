// <copyright file="Issue6729ExplicitArgumentConversionTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Compiler
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import Xunit

/// Issue #6729: `ConversionClassifier.BindClrParameterConversions` re-binds an
/// imported-call argument with `allowExplicit: true` (#481's erasure
/// coercions, kept as the #4012 "standing leniency"). That leniency silently
/// compiled conversions that throw at run time, e.g. `Calls.One[D](B())`
/// downcasting a `B` that is not a `D`. Roslyn reports CS1503 for each of
/// them. The leniency now applies only conversions that cannot fail:
/// dropping reference nullability, a fitting integer constant, and an enum
/// widening through its underlying type.
///
/// Discrimination (ADR-0154): on parent `a5b17f9dd` the `source-downcast`,
/// `variable-downcast` and `interface-to-class` rows of (cref:RejectedCases)
/// compile (exit 0); with the fix they report GS0156. The other rejected rows
/// and every (cref:AcceptedCases) row behave the same on both sides.
@Collection("Issue6729Console")
open class Issue6729ExplicitArgumentConversionTests {
    /// A conversion that can fail at run time is reported like the array-literal form.
    /// @param name The case name.
    /// @param body The G# statements.
    /// @param oracle The equivalent C# statements, which Roslyn must reject with CS1503.
    /// @param code The expected G# diagnostic.
    @Theory
    @MemberData("RejectedCases")
    func ExplicitArgumentConversionThatCanFail_IsRejected(name string, body string, oracle string, code string) {
        let tempDir = Directory.CreateTempSubdirectory("gs_6729_").FullName
        try {
            let libPath = CompileCSharpLibrary(tempDir)
            RejectCSharp(libPath, oracle)
            let appPath = Path.Combine(tempDir, name + ".dll")
            let log = Compile(tempDir, Prelude + body + "\n", appPath, libPath)
            Assert.False(File.Exists(appPath), "'$name' must not compile. Log:\n$log")
            let callLine = FirstBodyLine + body.Count((c char) -> c == '\n')
            Assert.True(
                log.Contains("App.gs($callLine,", StringComparison.Ordinal),
                "'$name' must be reported at the call. Log:\n$log"
            )
            Assert.True(log.Contains(code, StringComparison.Ordinal), "'$name' must report $code. Log:\n$log")
            Assert.False(log.Contains("GS9998", StringComparison.Ordinal), "'$name' must not crash. Log:\n$log")
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    /// Upcasts and the non-throwing conversions the leniency still applies compile, verify and run.
    /// @param name The case name.
    /// @param body The G# statements.
    /// @param expected The expected stdout line.
    @Theory
    @MemberData("AcceptedCases")
    func NonThrowingArgumentConversion_CompilesVerifiesAndRuns(name string, body string, expected string) {
        let tempDir = Directory.CreateTempSubdirectory("gs_6729_").FullName
        try {
            let libPath = CompileCSharpLibrary(tempDir)
            let appPath = Path.Combine(tempDir, name + ".dll")
            let log = Compile(tempDir, Prelude + body + "\n", appPath, libPath)
            Assert.True(File.Exists(appPath), "'$name' must compile. Log:\n$log")
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.True(exit == 0, "'$name' must run. Exit $exit:\n$output")
            Assert.Equal(expected, output.Trim())
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    /// Serializes tests that temporarily redirect process-wide console output.
    @CollectionDefinition("Issue6729Console", DisableParallelization = true)
    class Issue6729ConsoleCollection { }

    shared {
        private const FirstBodyLine int32 = 13

        private const Prelude string = `package P
import System
import System.Collections.Generic
import Issue6729.Library
open class B { }
class D : B { }
class Holder { prop Item D? -> D() }
enum Hue { Red, Green }
interface ISrc { }
class Src : ISrc { }
class SourceDerived : Base { }

`

        func RejectedCases() sequence[[]object] {
            // The fixed-`T` rows reach the CLR-argument leniency and silently compiled before #6729.
            yield []object{
                "source-downcast",
                "Console.WriteLine(Calls.One[D](B()))",
                "Calls.One<Derived>(new Base());",
                "GS0156"
            }
            yield []object{
                "variable-downcast",
                "let b B = B()\nConsole.WriteLine(Calls.One[D](b))",
                "Base b = new Base(); Calls.One<Derived>(b);",
                "GS0156"
            }
            yield []object{
                "object-downcast",
                "let o object = B()\nConsole.WriteLine(Calls.One[B](o))",
                "object o = new Base(); Calls.One<Base>(o);",
                "GS0156"
            }
            yield []object{
                "interface-to-class",
                "let s ISrc = Src()\nConsole.WriteLine(Calls.One[Src](s))",
                "IShape s = new Shape(); Calls.One<Shape>(s);",
                "GS0156"
            }
            // Applicability already rejects these kinds; the rows keep them from reaching the leniency.
            yield []object{
                "unboxing",
                "let o object = 1\nConsole.WriteLine(Calls.One[int32](o))",
                "object o = 1; Calls.One<int>(o);",
                "GS0159"
            }
            yield []object{
                "nullable-value",
                "let n int32? = nil\nConsole.WriteLine(Calls.One[int32](n))",
                "int? n = null; Calls.One<int>(n);",
                "GS0159"
            }
            yield []object{
                "explicit-user-defined",
                "Console.WriteLine(Calls.One[int32](Money()))",
                "Calls.One<int>(new Money());",
                "GS0159"
            }
            yield []object{
                "library-downcast",
                "let b Base = Base()\nConsole.WriteLine(Calls.Exact(b))",
                "Base b = new Base(); Calls.Exact(b);",
                "GS0159"
            }
        }

        func AcceptedCases() sequence[[]object] {
            yield []object{"upcast", "Console.WriteLine(Calls.One[B](D()))", "B"}
            yield []object{"library-upcast", "Console.WriteLine(Calls.One[Base](Derived()))", "Base"}
            yield []object{"fitting-constant", "Console.WriteLine(Calls.Byte(42))", "42"}
            yield []object{"enum-widening", "Console.WriteLine(Calls.Long(Hue.Green))", "1"}
            yield []object{
                "covariant-array",
                "Console.WriteLine(Calls.Elements[Base]([]SourceDerived{SourceDerived()}))",
                "Base"
            }
            yield []object{
                "nongeneric-covariant-array",
                "Console.WriteLine(Calls.Bases([]SourceDerived{SourceDerived()}))",
                "bases"
            }
            yield []object{
                "reference-nullability",
                "let xs = HashSet[B]()\nxs.Add(Holder().Item)\nConsole.WriteLine(xs.Count)",
                "1"
            }
        }

        private const LibrarySource string = `namespace Issue6729.Library;

public class Base { }
public class Derived : Base { }
public interface IShape { }
public class Shape : IShape { }
public struct Money { public static explicit operator int(Money m) => 1; }

public static class Calls
{
    public static string One<T>(T x) => typeof(T).Name;
    public static string Exact(Derived d) => "derived";
    public static string Long(long x) => x.ToString();
    public static string Byte(byte x) => x.ToString();
    public static string Elements<T>(T[] xs) => typeof(T).Name;
    public static string Bases(Base[] xs) => "bases";
}
`

        private func RejectCSharp(libPath string, statements string) {
            let references = TrustedPlatformAssemblies()
                .Append(libPath)
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
            let compilation = CSharpCompilation.Create(
                "Oracle",
                []SyntaxTree{
                    CSharpSyntaxTree.ParseText(
                        "using Issue6729.Library;\nclass Program { static void Main() { " + statements + " } }"
                    )
                },
                references,
                CSharpCompilationOptions(OutputKind.ConsoleApplication)
            )
            using let stream = MemoryStream()
            let result = compilation.Emit(stream)
            Assert.False(result.Success)
            Assert.Contains(result.Diagnostics, (diagnostic Diagnostic) -> diagnostic.Id == "CS1503")
        }

        private func CompileCSharpLibrary(tempDir string) string {
            let references = TrustedPlatformAssemblies().Select(
                (path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))
            )
            let compilation = CSharpCompilation.Create(
                "Issue6729.Library",
                []SyntaxTree{CSharpSyntaxTree.ParseText(LibrarySource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithDeterministic(true)
            )
            let path = Path.Combine(tempDir, "Issue6729.Library.dll")
            let result = compilation.Emit(path)
            Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
            return path
        }

        private func Compile(dir string, source string, outPath string, libPath string) string {
            let srcPath = Path.Combine(dir, "App.gs")
            File.WriteAllText(srcPath, source)
            let args = List[string]{
                "/out:" + outPath,
                "/targetframework:net10.0",
                "/target:exe",
                "/reference:" + libPath
            }
            args.AddRange(TrustedPlatformAssemblies().Select((path string) -> ("/reference:" + path)))
            args.Add(srcPath)
            using let compileOut = StringWriter()
            using let compileErr = StringWriter()
            let prevOut = Console.Out
            let prevErr = Console.Error
            Console.SetOut(compileOut)
            Console.SetError(compileErr)
            try {
                Program.Main(args.ToArray())
            } finally {
                Console.SetOut(prevOut)
                Console.SetError(prevErr)
            }
            return compileOut.ToString() + compileErr.ToString()
        }

        private func RunDotnet(assemblyPath string)(Exit int32, Output string) {
            let psi = ProcessStartInfo("dotnet", "\"$assemblyPath\""){
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                WorkingDirectory = Path.GetDirectoryName(assemblyPath) ?? "."
            }
            using let process = Process.Start(psi) ?? throw InvalidOperationException("could not start dotnet")
            let stdout = process.StandardOutput.ReadToEndAsync()
            let stderr = process.StandardError.ReadToEndAsync()
            process.WaitForExit()
            return (process.ExitCode, stdout.GetAwaiter().GetResult() + stderr.GetAwaiter().GetResult())
        }

        private func TrustedPlatformAssemblies() IEnumerable[string] {
            let tpa string? = AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string
            if string.IsNullOrEmpty(tpa) {
                return Enumerable.Empty[string]()
            }
            return tpa.Split(Path.PathSeparator).Where(File.Exists)
        }
    }
}
