// <copyright file="Issue6354NonGenericClrMethodGroupNullabilityTests.gs" company="GSharp">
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
import System.Text
import Xunit

/// Issue #6354: ordinary non-generic CLR method-group conversions must enforce
/// declaration-aware return and parameter nullability through canonical ADR-0193
/// readers while preserving ADR-0186 oblivious (`T!`) interop and the approved
/// nullable extension-receiver policy.
class Issue6354NonGenericClrMethodGroupNullabilityTests {
    @Fact
    func StaticNonGeneric_NullableReturnAndParameterContracts_MatchRoslynAndRun() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_static_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let references = BuildRoslynReferences(libPath)

            // Native Roslyn controls: nullable return to non-null delegate raises CS8619,
            // and nullable delegate parameter to non-null method parameter raises CS8622.
            let csErrors = Dictionary[string, ReportDiagnostic]()
            csErrors["CS8619"] = ReportDiagnostic.Error
            csErrors["CS8621"] = ReportDiagnostic.Error
            csErrors["CS8622"] = ReportDiagnostic.Error
            let csOptions = CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                NullableContextOptions.Enable
            )
                .WithSpecificDiagnosticOptions(csErrors)

            let badRetCs = CSharpCompilation.Create("NativeBadReturn", []SyntaxTree{CSharpSyntaxTree.ParseText(`#nullable enable
using System;
using NonGenericNullabilityControl;
public static class Probe
{
    public static Func<string, string> Bad() => Api.NonGenericEcho;
}
`)}, references, csOptions)
            let badRetResult = badRetCs.Emit(Path.Combine(tempDir, "NativeBadReturn.dll"))
            Assert.False(badRetResult.Success)
            Assert.Contains(badRetResult.Diagnostics, (d Diagnostic) -> d.Id == "CS8619" || d.Id == "CS8621")

            let badParamCs = CSharpCompilation.Create("NativeBadParam", []SyntaxTree{CSharpSyntaxTree.ParseText(`#nullable enable
using System;
using NonGenericNullabilityControl;
public static class Probe
{
    public static Func<string?, string?> Bad() => Api.NonGenericEcho;
}
`)}, references, csOptions)
            let badParamResult = badParamCs.Emit(Path.Combine(tempDir, "NativeBadParam.dll"))
            Assert.False(badParamResult.Success)
            Assert.Contains(badParamResult.Diagnostics, (d Diagnostic) -> d.Id == "CS8622")

            // Exact #6354 reproducer: nullable return -> non-null delegate return must be rejected.
            AssertRejectedWithSingleGs0218(tempDir, libPath, "BadStaticReturn.gs", `import System
import NonGenericNullabilityControl

let bad Func[string, string] = Api.NonGenericEcho
`, "(4,32,4,50): error GS0218:")

            // Native function type and user delegate forms must enforce the same return contract.
            AssertRejectedWithSingleGs0218(tempDir, libPath, "BadNativeFnReturn.gs", `import NonGenericNullabilityControl

let bad (string) -> string = Api.NonGenericEcho
`, "(3,30,3,48): error GS0218:")

            AssertRejectedWithSingleGs0218(tempDir, libPath, "BadImportedDelegateReturn.gs", `import NonGenericNullabilityControl

let bad NonNullCsDelegate = Api.NonGenericEcho
`, "(3,29,3,47): error GS0218:")

            AssertRejectedWithSingleGs0218(tempDir, libPath, "BadObjectReturn.gs", `import System
import NonGenericNullabilityControl

let bad Func[string, object] = Api.NonGenericEcho
`, "(4,32,4,50): error GS0218:")

            // Parameter contravariance: nullable delegate param -> non-null method param must be rejected.
            AssertRejectedWithSingleGs0218(tempDir, libPath, "BadStaticParam.gs", `import System
import NonGenericNullabilityControl

let bad Func[string?, string?] = Api.NonGenericEcho
`, "(4,34,4,52): error GS0218:")

            // Positive controls: matching nullable return, contravariant nullable parameter,
            // and parameter-nullability-guided overload selection all compile, ILVerify, and run.
            let goodPath = Path.Combine(tempDir, "GoodStatic.dll")
            let goodLog = Compile(tempDir, "GoodStatic.gs", `package P
import System
import NonGenericNullabilityControl

let ok Func[string, string?] = Api.NonGenericEcho
let okFn (string) -> string? = Api.NonGenericEcho
let contravariant Func[string, string] = Api.TakeNullable
let overloadPick Func[string?, string] = Api.Overloaded
Console.WriteLine((ok("x") == nil).ToString())
Console.WriteLine((okFn("y") == nil).ToString())
Console.WriteLine(contravariant("ok"))
Console.WriteLine(overloadPick(nil))
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "Positive static contracts must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "GoodStatic must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"True", "True", "ok", "obj:nil"}, SplitLines(output))

            // Overload selection selects more-specific string overload, then rejects its string? return.
            AssertRejectedWithSingleGs0218(tempDir, libPath, "BadOverloadReturn.gs", `import System
import NonGenericNullabilityControl

let bad Func[string, string] = Api.Overloaded
`, "(4,32,4,46): error GS0218:")
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func InstanceAndConstructedGenericOwners_EnforceReturnAndParameterNullability() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_instance_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)

            // Plain instance method returning string? -> Func[string] rejected.
            AssertRejectedWithSingleGs0218(tempDir, libPath, "BadPlainInstanceReturn.gs", `import System
import NonGenericNullabilityControl

let holder = PlainHolder()
let bad Func[string] = holder.GetMaybe
`, "(5,24,5,39): error GS0218:")

            // Plain instance method expecting non-null string -> Action[string?] rejected.
            AssertRejectedWithSingleGs0218(tempDir, libPath, "BadPlainInstanceParam.gs", `import System
import NonGenericNullabilityControl

let holder = PlainHolder()
let bad Action[string?] = holder.AcceptNonNull
`, "(5,27,5,47): error GS0218:")

            // Constructed generic instance receiver: Box[string?].Get -> Func[string] rejected.
            AssertRejectedWithSingleGs0218(tempDir, libPath, "BadBoxInstanceReturn.gs", `import System
import NonGenericNullabilityControl

let box = Box[string?](nil)
let bad Func[string] = box.Get
`, "(5,24,5,31): error GS0218:")

            // Constructed generic instance receiver: Box[string].Take -> Action[string?] rejected.
            AssertRejectedWithSingleGs0218(tempDir, libPath, "BadBoxInstanceParam.gs", `import System
import NonGenericNullabilityControl

let box = Box[string]("seed")
let bad Action[string?] = box.Take
`, "(5,27,5,35): error GS0218:")

            // Constructed generic static owner: Box[string?].Make -> Func[string?, string] rejected.
            AssertRejectedWithSingleGs0218(tempDir, libPath, "BadBoxStaticReturn.gs", `import System
import NonGenericNullabilityControl

let bad Func[string?, string] = Box[string?].Make
`, "(4,33,4,50): error GS0218:")

            // Constructed generic static owner: Box[string].Make -> Func[string?, string] rejected.
            AssertRejectedWithSingleGs0218(tempDir, libPath, "BadBoxStaticParam.gs", `import System
import NonGenericNullabilityControl

let bad Func[string?, string] = Box[string].Make
`, "(4,33,4,49): error GS0218:")

            // Positive controls for plain, constructed generic instance, and constructed generic static owners.
            let goodPath = Path.Combine(tempDir, "GoodInstanceAndBox.dll")
            let goodLog = Compile(tempDir, "GoodInstanceAndBox.gs", `package P
import System
import NonGenericNullabilityControl

let holder = PlainHolder()
let getPlain Func[string?] = holder.GetMaybe
let takePlain Action[string] = holder.AcceptNonNull
let nullableBox = Box[string?](nil)
let getNullable Func[string?] = nullableBox.Get
let getNullableObj Func[object?] = nullableBox.Get
let setNullable Action[string] = nullableBox.Take
let nonNullBox = Box[string]("init")
let getNonNull Func[string] = nonNullBox.Get
let setNonNull Action[string] = nonNullBox.Take
let makeNullable Func[string?, string?] = Box[string?].Make
let makeNonNull Func[string, string] = Box[string].Make

takePlain("p")
setNullable("n")
setNonNull("s")
Console.WriteLine((getPlain() == nil).ToString())
Console.WriteLine(getNullable() ?? "<nil>")
Console.WriteLine((getNullableObj() ?? "<nil>").ToString())
Console.WriteLine(getNonNull())
Console.WriteLine((makeNullable(nil) == nil).ToString())
Console.WriteLine(makeNonNull("m"))
`, goodPath, "/target:exe", "/reference:" + libPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(File.Exists(goodPath), "Positive instance/box contracts must compile. Log:\n$goodLog")
            IlVerifier.Verify(goodPath, []string{libPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "GoodInstanceAndBox must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"True", "n", "n", "s", "True", "m"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    @Fact
    func InnerNullabilityByRefAndNonGenericExtensions_EnforceContractsAndPreserveObliviousAndReceiverPolicy() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6354_inner_").FullName
        try {
            let libPath = CompileCSharpProducer(tempDir)
            let obliviousLibPath = CompileCSharpObliviousProducer(tempDir)

            // Inner nullability mismatch on return and parameter.
            AssertRejectedWithSingleGs0218(tempDir, libPath, "BadInnerReturn.gs", `import System
import System.Collections.Generic
import NonGenericNullabilityControl

let bad Func[List[string]] = Api.GetNullableList
`, "(5,30,5,49): error GS0218:")

            AssertRejectedWithSingleGs0218(tempDir, libPath, "BadInnerParam.gs", `import System
import System.Collections.Generic
import NonGenericNullabilityControl

let bad Action[List[string?]] = Api.TakeNonNullList
`, "(5,33,5,52): error GS0218:")

            // By-ref parameter invariance: ref string delegate vs ref string? CLR method.
            AssertRejectedWithSingleGs0218(tempDir, libPath, "BadByRefParam.gs", `import NonGenericNullabilityControl

let bad MutateNonNull = Api.MutateNullable
`, "(3,25,3,43): error GS0218:")

            // Non-generic extension method returning string? -> Func[string] rejected.
            AssertRejectedWithSingleGs0218(tempDir, libPath, "BadNonGenericExtReturn.gs", `import System
import NonGenericNullabilityControl

let bad Func[string] = "hi".MaybeSuffix
`, "(4,24,4,40): error GS0218:")

            // ADR-0186 §3 rule 3: oblivious List<string> (List[string!]!) must NOT convert to List[string].
            AssertRejectedWithSingleGs0218(tempDir, obliviousLibPath, "BadObliviousInnerList.gs", `import System
import System.Collections.Generic
import ObliviousNonGenericControl

let bad Func[List[string]] = LegacyApi.GetLegacyList
`, "(5,30,5,53): error GS0218:")

            // Positive controls:
            // - matching inner nullability,
            // - matching ref string?,
            // - non-generic extension returning string?,
            // - approved nullable extension receiver (List[int32]? -> Enumerable.Count),
            // - ADR-0186 oblivious top-level string! -> string and List[string!]! -> List[string?].
            let goodPath = Path.Combine(tempDir, "GoodInnerAndOblivious.dll")
            let goodLog = Compile(tempDir, "GoodInnerAndOblivious.gs", `package P
import System
import System.Collections.Generic
import System.Linq
import NonGenericNullabilityControl
import ObliviousNonGenericControl

let getList Func[List[string?]] = Api.GetNullableList
let takeList Action[List[string]] = Api.TakeNonNullList
let mutate MutateNullableRef = Api.MutateNullable
let extNullable Func[string?] = "hi".MaybeSuffix
let maybeNums List[int32]? = List[int32]{1, 2, 3}
let countFn Func[int32] = maybeNums.Count
let legacyEcho Func[string, string] = LegacyApi.ObliviousEcho
let legacyNullable Func[string?, string?] = LegacyApi.ObliviousEcho
let legacyList Func[List[string?]] = LegacyApi.GetLegacyList

let items = getList()
takeList(List[string]{"a"})
var slot string? = "before"
mutate(&slot)
Console.WriteLine(items.Count.ToString())
Console.WriteLine((slot == nil).ToString())
Console.WriteLine((extNullable() == nil).ToString())
Console.WriteLine(countFn().ToString())
Console.WriteLine(legacyEcho("oblivious"))
Console.WriteLine(legacyNullable("ok") ?? "<nil>")
Console.WriteLine(legacyList().Count.ToString())
`, goodPath, "/target:exe", "/reference:" + libPath, "/reference:" + obliviousLibPath)
            Assert.DoesNotContain("error GS", goodLog, StringComparison.Ordinal)
            Assert.True(
                File.Exists(goodPath),
                "Positive inner/oblivious/extension controls must compile. Log:\n$goodLog"
            )
            IlVerifier.Verify(goodPath, []string{libPath, obliviousLibPath})
            let (exitCode, output) = RunDotnet(goodPath)
            Assert.True(exitCode == 0, "GoodInnerAndOblivious must run cleanly. Exit $exitCode:\n$output")
            Assert.Equal([]string{"1", "True", "True", "3", "oblivious", "ok", "1"}, SplitLines(output))
        } finally {
            Directory.Delete(tempDir, recursive: true)
        }
    }

    shared {
        private const RunTimeout int32 = 30000

        private const EnabledProducerSource string = `#nullable enable
using System;
using System.Collections.Generic;

namespace NonGenericNullabilityControl;

public delegate string NonNullCsDelegate(string value);

public delegate void MutateNonNull(ref string value);

public delegate void MutateNullableRef(ref string? value);

public static class Api
{
    public static string? NonGenericEcho(string value) => null;

    public static string TakeNullable(string? value) => value ?? "<nil>";

    public static string? Overloaded(string value) => null;

    public static string Overloaded(object? value) => value == null ? "obj:nil" : "obj:" + value;

    public static List<string?> GetNullableList() => new List<string?> { null };

    public static void TakeNonNullList(List<string> items) { }

    public static void MutateNullable(ref string? value) => value = null;
}

public static class StringExtensions
{
    public static string? MaybeSuffix(this string value) => null;
}

public sealed class PlainHolder
{
    public string? GetMaybe() => null;

    public void AcceptNonNull(string value) { }
}

public sealed class Box<T>
{
    private T _value;

    public Box(T value) => _value = value;

    public T Get() => _value;

    public void Take(T value) => _value = value;

    public static T Make(T value) => value;
}
`

        private const ObliviousProducerSource string = `#nullable disable
using System.Collections.Generic;

namespace ObliviousNonGenericControl;

public static class LegacyApi
{
    public static string ObliviousEcho(string value) => value;

    public static List<string> GetLegacyList() => new List<string> { "legacy" };
}
`

        private func AssertRejectedWithSingleGs0218(
            tempDir string,
            libPath string,
            fileName string,
            source string,
            expectedSpanPrefix string
        ) {
            let outPath = Path.Combine(tempDir, Path.GetFileNameWithoutExtension(fileName) + ".dll")
            let log = Compile(tempDir, fileName, source, outPath, "/target:exe", "/reference:" + libPath)
            Assert.False(File.Exists(outPath), "$fileName must not emit. Log:\n$log")
            Assert.True(
                log.Contains(expectedSpanPrefix, StringComparison.Ordinal),
                "Expected '$expectedSpanPrefix' for $fileName. Log:\n$log"
            )
            let errorCount = SplitLines(log).Count(
                (line string) -> line.Contains(": error GS", StringComparison.Ordinal)
            )
            Assert.True(errorCount == 1, "Expected 1 error for $fileName, got $errorCount. Log:\n$log")
        }

        private func CompileCSharpProducer(tempDir string) string {
            let references = TrustedPlatformAssemblies().Select(
                (path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))
            )
                .ToArray()
            let compilation = CSharpCompilation.Create(
                "NonGenericNullabilityControl",
                []SyntaxTree{CSharpSyntaxTree.ParseText(EnabledProducerSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Enable
                )
            )
            let libPath = Path.Combine(tempDir, "NonGenericNullabilityControl.dll")
            let emitResult = compilation.Emit(libPath)
            Assert.True(
                emitResult.Success,
                string.Join(Environment.NewLine, emitResult.Diagnostics.Select((d Diagnostic) -> d.ToString()))
            )
            return libPath
        }

        private func CompileCSharpObliviousProducer(tempDir string) string {
            let references = TrustedPlatformAssemblies().Select(
                (path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))
            )
                .ToArray()
            let compilation = CSharpCompilation.Create(
                "ObliviousNonGenericControl",
                []SyntaxTree{CSharpSyntaxTree.ParseText(ObliviousProducerSource)},
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary).WithNullableContextOptions(
                    NullableContextOptions.Disable
                )
            )
            let libPath = Path.Combine(tempDir, "ObliviousNonGenericControl.dll")
            let emitResult = compilation.Emit(libPath)
            Assert.True(
                emitResult.Success,
                string.Join(Environment.NewLine, emitResult.Diagnostics.Select((d Diagnostic) -> d.ToString()))
            )
            return libPath
        }

        private func BuildRoslynReferences(libPath string) List[MetadataReference] {
            let references = TrustedPlatformAssemblies().Select(
                (path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))
            )
                .ToList()
            references.Add(MetadataReference.CreateFromFile(libPath))
            return references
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

        private func TrustedPlatformAssemblies() IEnumerable[string] {
            let tpa string? = AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string
            if string.IsNullOrEmpty(tpa) {
                return Enumerable.Empty[string]()
            }
            return tpa.Split(Path.PathSeparator).Where(File.Exists)
        }
    }
}
