// <copyright file="Issue6296TransitiveSubstitutedConstraintForwardingTests.gs" company="GSharp">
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
import System.Security.Cryptography
import System.Text
import Xunit

/// Issue #6296: transitive type-parameter bounds forward imported substituted
/// interface and base-class constraints across both concrete and erased type
/// arguments while preserving unsatisfied-constraint and nullability rejections.
open class Issue6296TransitiveSubstitutedConstraintForwardingTests {
    @Fact
    func OriginalReproducer_CompilesVerifiesAndMatchesNativeCSharp() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_repro_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let producerHashBefore = Sha256Hex(libPath)
            let nativePath = CompileCSharpConsumer(tempDir, libPath)
            let (nativeExit, nativeOutput) = RunDotnet(nativePath)
            Assert.True(nativeExit == 0, "native C# consumer must run cleanly. Exit $nativeExit:\n$nativeOutput")

            let appPath = Path.Combine(tempDir, "Consumer.dll")
            let appLog = Compile(
                tempDir,
                "Consumer.gs",
                OriginalReproducerExeSource,
                appPath,
                "/target:exe",
                "/reference:" + libPath
            )
            Assert.DoesNotContain("GS9998", appLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", appLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0152", appLog, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "original #6296 reproducer must compile. Log:\n$appLog")
            IlVerifier.Verify(appPath, []string{libPath})
            let (gsExit, gsOutput) = RunDotnet(appPath)
            Assert.True(gsExit == 0, "G# consumer must run cleanly. Exit $gsExit:\n$gsOutput")
            let expectedLines = SplitLines(nativeOutput)
            let actualLines = SplitLines(gsOutput)
            Assert.NotEmpty(expectedLines)
            Assert.Equal(expectedLines, actualLines)
            Assert.Equal(producerHashBefore, Sha256Hex(libPath))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Theory
    @MemberData("ForwardedCases")
    func SubstitutedConstraintForwarding_CompilesVerifiesAndRuns(name string, source string, expectedLines[]string) {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_pos_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let appPath = Path.Combine(tempDir, name + ".dll")
            let appLog = Compile(tempDir, name + ".gs", source, appPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("GS9998", appLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0159", appLog, StringComparison.Ordinal)
            Assert.DoesNotContain("GS0152", appLog, StringComparison.Ordinal)
            Assert.True(File.Exists(appPath), "'$name' must compile. Log:\n$appLog")
            IlVerifier.Verify(appPath, []string{libPath})
            let (exit, output) = RunDotnet(appPath)
            Assert.True(exit == 0, "'$name' must run cleanly. Exit $exit:\n$output")
            Assert.NotEmpty(expectedLines)
            Assert.Equal(expectedLines, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Theory
    @MemberData("RejectedCases")
    func UnsatisfiedOrUnsoundConstraint_IsRejectedWithExactSpan(
        name string,
        source string,
        expectedDiagnosticHeader string
    ) {
        let tempDir = Directory.CreateTempSubdirectory("gs_6296_neg_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let appPath = Path.Combine(tempDir, name + ".dll")
            let appLog = Compile(tempDir, name + ".gs", source, appPath, "/target:library", "/reference:" + libPath)
            Assert.False(File.Exists(appPath), "'$name' must not compile. Log:\n$appLog")
            Assert.DoesNotContain("GS9998", appLog, StringComparison.Ordinal)
            Assert.True(
                appLog.Contains(expectedDiagnosticHeader, StringComparison.Ordinal),
                "'$name' must report '$expectedDiagnosticHeader'. Log:\n$appLog"
            )
            let occurrences = appLog.Split("GS0159", StringSplitOptions.None).Length - 1
            Assert.True(occurrences == 1, "'$name' must report GS0159 once, saw $occurrences. Log:\n$appLog")
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    shared {
        private const RunTimeout int32 = 60_000

        private const ProducerSource string = `using System;
using System.Collections.Generic;

namespace ForwardingControl;

public class Box<T>
{
    public T Value { get; }
    public Box(T value) => Value = value;
}

public static class Api
{
    public static IEnumerable<T> View<T, U>(T value, U items)
        where U : IList<T> => new[] { value };

    public static T NeedsBox<T, U>(U box)
        where U : Box<T> => box.Value;

    public static string NeedsEquatable<T>()
        where T : IEquatable<T> => typeof(T).Name;
}
`

        private const NativeConsumerSource string = `using System;
using System.Collections.Generic;
using ForwardingControl;

public static class Program
{
    private static IEnumerable<string> Direct<V>(string value, V items)
        where V : IList<string> => Api.View<string, V>(value, items);

    private static IEnumerable<string> Transitive<V, W>(string value, W items)
        where V : IList<string>
        where W : V => Api.View<string, W>(value, items);

    public static void Main()
    {
        var items = new List<string> { "seed" };
        foreach (var item in Direct("direct", items))
        {
            Console.WriteLine(item);
        }
        foreach (var item in Transitive<List<string>, List<string>>("transitive", items))
        {
            Console.WriteLine(item);
        }
    }
}
`

        private const OriginalReproducerExeSource string = `package P
import System
import System.Collections.Generic
import ForwardingControl

func Direct[V IList[string]](value string, items V) IEnumerable[string] ->
    Api.View[string, V](value, items)

func Transitive[V IList[string], W V](value string, items W) IEnumerable[string] ->
    Api.View[string, W](value, items)

let items = List[string]{"seed"}
for item in Direct[List[string]]("direct", items) {
    Console.WriteLine(item)
}
for item in Transitive[List[string], List[string]]("transitive", items) {
    Console.WriteLine(item)
}
`

        public func ForwardedCases() IEnumerable[[]object] -> [][]object{[]object{"TransitiveInferredTypeArgs", `package P
import System
import System.Collections.Generic
import ForwardingControl

func Transitive[V IList[string], W V](value string, items W) IEnumerable[string] ->
    Api.View(value, items)

for item in Transitive[List[string], List[string]]("inferred", List[string]{}) {
    Console.WriteLine(item)
}`, []string{"inferred"}}, []object{"ThreeHopTransitiveChain", `package P
import System
import System.Collections.Generic
import ForwardingControl

func Deep[A IList[string], B A, C B](value string, items C) IEnumerable[string] ->
    Api.View[string, C](value, items)

for item in Deep[List[string], List[string], List[string]]("deep", List[string]{}) {
    Console.WriteLine(item)
}`, []string{"deep"}}, []object{"ClassBoundImplementingConstructedInterface", `package P
import System
import System.Collections.Generic
import ForwardingControl

func DirectClass[V List[string]](value string, items V) IEnumerable[string] ->
    Api.View[string, V](value, items)

func TransitiveClass[V List[string], W V](value string, items W) IEnumerable[string] ->
    Api.View[string, W](value, items)

let xs = List[string]{}
for item in DirectClass[List[string]]("direct-class", xs) {
    Console.WriteLine(item)
}
for item in TransitiveClass[List[string], List[string]]("transitive-class", xs) {
    Console.WriteLine(item)
}`, []string{"direct-class", "transitive-class"}}, []object{"ConstructedBaseClassBoundDirectAndTransitive", `package P
import System
import ForwardingControl

func DirectBox[V Box[string]](box V) string -> Api.NeedsBox[string, V](box)
func TransitiveBox[V Box[string], W V](box W) string -> Api.NeedsBox[string, W](box)

let b = Box[string]("boxed")
Console.WriteLine(DirectBox[Box[string]](b))
Console.WriteLine(TransitiveBox[Box[string], Box[string]](b))`, []string{
                    "boxed",
                    "boxed"
                }}, []object{"TransitiveWithErasedTypeParameterAndUserClass", `package P
import System
import System.Collections.Generic
import ForwardingControl

class GsItem(Name string) {
    public prop Label string -> Name
}

func TransitiveOpen[X, V IList[X], W V](value X, items W) IEnumerable[X] ->
    Api.View[X, W](value, items)

func TransitiveUser[V IList[GsItem], W V](value GsItem, items W) IEnumerable[GsItem] ->
    Api.View[GsItem, W](value, items)

let item = GsItem("user-item")
let list = List[GsItem]{}
for x in TransitiveOpen[GsItem, List[GsItem], List[GsItem]](item, list) {
    Console.WriteLine(x.Label)
}
for x in TransitiveUser[List[GsItem], List[GsItem]](item, list) {
    Console.WriteLine(x.Label)
}`, []string{"user-item", "user-item"}}, []object{"TransitiveMatchingNullableElement", `package P
import System
import System.Collections.Generic
import ForwardingControl

func TransitiveNullable[V IList[string?], W V](value string?, items W) IEnumerable[string?] ->
    Api.View[string?, W](value, items)

for item in TransitiveNullable[List[string?], List[string?]]("nullable-ok", List[string?]{}) {
    Console.WriteLine(item ?? "<nil>")
}`, []string{"nullable-ok"}}}

        public func RejectedCases() IEnumerable[[]object] -> [][]object{[]object{"WrongSubstitutedElementType", `import System.Collections.Generic
import ForwardingControl

func Bad[V IList[int32], W V](value string, items W) IEnumerable[string] ->
    Api.View[string, W](value, items)
`, "WrongSubstitutedElementType.gs(5,9,5,38): error GS0159: Cannot find function View."}, []object{
                "UnconstrainedTransitiveParameter",
                `import System.Collections.Generic
import ForwardingControl

func Bad[V, W V](value string, items W) IEnumerable[string] ->
    Api.View[string, W](value, items)
`,
                "UnconstrainedTransitiveParameter.gs(5,9,5,38): error GS0159: Cannot find function View."
            }, []object{"InnerNullabilityMismatch", `import System.Collections.Generic
import ForwardingControl

func Bad[V IList[string?], W V](value string, items W) IEnumerable[string] ->
    Api.View[string, W](value, items)
`, "InnerNullabilityMismatch.gs(5,9,5,38): error GS0159: Cannot find function View."}, []object{
                "WrongSubstitutedBaseClassBound",
                `import ForwardingControl

func Bad[V Box[int32], W V](box W) string ->
    Api.NeedsBox[string, W](box)
`,
                "WrongSubstitutedBaseClassBound.gs(4,9,4,33): error GS0159: Cannot find function NeedsBox."
            }, []object{"ErasedMismatchedTypeParameter", `import System.Collections.Generic
import ForwardingControl

func Bad[X, Y, V IList[X], W V](value Y, items W) IEnumerable[Y] ->
    Api.View[Y, W](value, items)
`, "ErasedMismatchedTypeParameter.gs(5,9,5,33): error GS0159: Cannot find function View."}, []object{
                "SelfReferentialErasedGuardPreserved",
                `import System
import ForwardingControl

class GsEq : IEquatable[GsEq] {
    public func Equals(other GsEq?) bool -> other != nil
}

func Bad[T GsEq]() string ->
    Api.NeedsEquatable[T]()
`,
                "SelfReferentialErasedGuardPreserved.gs(9,9,9,28): error GS0159: Cannot find function NeedsEquatable."
            }}

        private func CompileCSharpProducer(tempDir string) string {
            let references = TrustedPlatformAssemblies().Select(
                (path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))
            )
                .ToList()
            let compilation = CSharpCompilation.Create(
                "ForwardingControl",
                []SyntaxTree{CSharpSyntaxTree.ParseText(ProducerSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let libPath = Path.Combine(tempDir, "ForwardingControl.dll")
            let result = compilation.Emit(libPath)
            Assert.True(
                result.Success,
                "C# producer must compile:\n" + string.Join(
                    "\n",
                    result.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                )
            )
            return libPath
        }

        private func CompileCSharpConsumer(tempDir string, producerPath string) string {
            let references = TrustedPlatformAssemblies().Select(
                (path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))
            )
                .ToList()
            references.Add(MetadataReference.CreateFromFile(producerPath))
            let compilation = CSharpCompilation.Create(
                "NativeConsumer",
                []SyntaxTree{CSharpSyntaxTree.ParseText(NativeConsumerSource)},
                references,
                CSharpCompilationOptions(OutputKind.ConsoleApplication).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let exePath = Path.Combine(tempDir, "NativeConsumer.dll")
            let result = compilation.Emit(exePath)
            Assert.True(
                result.Success,
                "native C# consumer must compile:\n" + string.Join(
                    "\n",
                    result.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
                )
            )
            let runtimeConfigPath = Path.Combine(tempDir, "NativeConsumer.runtimeconfig.json")
            File.WriteAllText(runtimeConfigPath, `{
  "runtimeOptions": {
    "tfm": "net10.0",
    "framework": {
      "name": "Microsoft.NETCore.App",
      "version": "10.0.0"
    }
  }
}`)
            return exePath
        }

        private func Compile(dir string, fileName string, source string, outPath string, extra ...string) string {
            let srcPath = Path.Combine(dir, fileName)
            File.WriteAllText(srcPath, source)
            let args = List[string]{"/out:" + outPath, "/targetframework:net10.0"}
            args.AddRange(extra)
            for reference in TrustedPlatformAssemblies() {
                args.Add("/reference:" + reference)
            }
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
            if !process.WaitForExit(RunTimeout) {
                try {
                    process.Kill(entireProcessTree: true)
                } catch (InvalidOperationException) {
                    // The process exited between the timeout and the kill.

                }
                return (-1, "timed out after ${RunTimeout / 1000}s.")
            }
            let output = StringBuilder()
            output.Append(stdout.GetAwaiter().GetResult())
            output.Append(stderr.GetAwaiter().GetResult())
            return (process.ExitCode, output.ToString())
        }

        private func SplitLines(output string)[]string -> output
            .Split('\n')
            .Select((line string) -> line.TrimEnd('\r'))
            .Where((line string) -> line.Length > 0)
            .ToArray()

        private func Sha256Hex(path string) string {
            using let stream = File.OpenRead(path)
            return Convert.ToHexString(SHA256.HashData(stream))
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
