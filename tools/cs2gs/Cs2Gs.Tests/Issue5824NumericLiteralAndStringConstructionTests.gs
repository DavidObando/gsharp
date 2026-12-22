// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Printing
import Cs2Gs.Pipeline
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Text
import Xunit

open class Issue5824NumericLiteralTranslationTests {
    @Theory
    @InlineData("argument")
    @InlineData("return")
    @InlineData("array")
    @InlineData("collection")
    @InlineData("conditional")
    @InlineData("default")
    func IntegerLiterals_PreserveNumericDestinationAndRuntimeOutput(position string) {
        let source = StringBuilder("using System; using System.Collections.Generic; public class P {")
        let main = StringBuilder("public static void Main() {")
        let literals = []string{
            "1",
            "-1",
            "+1",
            "0",
            "1L",
            "-1L",
            "+1L",
            "0L",
            "0xAE",
            "0b1010",
            "1_000",
            "1 + 2",
            "((1))",
            "16777217",
            "9007199791611905L",
            "9223372036854775807L",
            "long.MinValue"
        }
        let types = if position == "default" {
            []string{"float", "float?", "double", "double?", "decimal", "decimal?"}
        } else {
            []string{"float", "float?", "double", "decimal"}
        }
        for var typeIndex = 0; typeIndex < types.Length; typeIndex++ {
            let type = types[typeIndex]
            let typeTag = typeIndex.ToString()
            let suffix = if type == "decimal" {
                "m"
            } else if type == "double" {
                "d"
            } else {
                "f"
            }
            if position == "array" || position == "collection" {
                let container = if position == "array" {
                    type + "[]"
                } else {
                    "List<" + type + ">"
                }
                source.Append(
                    "static " +
                        container +
                        " Values" +
                        typeTag +
                        "() => new " +
                        container +
                        " { " +
                        string.Join(", ", literals) +
                        " };"
                )
                main.Append("foreach (var value in Values" + typeTag + "()) Console.WriteLine(value);")
                continue
            }
            if position == "argument" {
                source.Append("static " + type + " F" + typeTag + "(" + type + " value) => value;")
            }
            for var literalIndex = 0; literalIndex < literals.Length; literalIndex++ {
                let name = "R${typeIndex}_${literalIndex}"
                let literal = literals[literalIndex]
                if position == "default" {
                    source.Append("static " + type + " " + name + "(" + type + " value = " + literal + ") => value;")
                } else {
                    let expression = if position == "argument" {
                        "F" + typeTag + "(" + literal + ")"
                    } else if position == "conditional" {
                        "choose ? " + literal + " : 2" + suffix
                    } else {
                        literal
                    }
                    let parameters = if position == "conditional" {
                        "bool choose"
                    } else {
                        ""
                    }
                    source.Append("static " + type + " " + name + "(" + parameters + ") => " + expression + ";")
                }
                if position == "conditional" {
                    main.Append("Console.WriteLine(" + name + "(true)); Console.WriteLine(" + name + "(false));")
                } else {
                    main.Append("Console.WriteLine(" + name + "());")
                }
            }
        }
        source.Append(main.ToString() + "} }")
        LiteralConstructionRuntimeParity.AssertMatches(source.ToString())
    }

    @Fact
    func DecimalDefaults_PreserveScaleAndSignedZeroBits() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
public class P
{
    static int NegScaledZero(decimal value = -0.00m) => decimal.GetBits(value)[3];
    static int PosZero(decimal value = 0m) => decimal.GetBits(value)[3];
    static int PosScaledZero(decimal value = 0.00m) => decimal.GetBits(value)[3];
    static int ScaledNonZero(decimal value = 1.50m) => decimal.GetBits(value)[3];
    static int NullableNegScaledZero(decimal? value = -0.00m) => decimal.GetBits(value!.Value)[3];
    public static void Main()
    {
        var f = (decimal value = -0.00m) => decimal.GetBits(value)[3];
        Console.WriteLine(NegScaledZero());
        Console.WriteLine(PosZero());
        Console.WriteLine(PosScaledZero());
        Console.WriteLine(ScaledNonZero());
        Console.WriteLine(NullableNegScaledZero());
        Console.WriteLine(f());
    }
}`)
    }
}

open class Issue5826StringConstructionTranslationTests {
    @Fact
    func KeywordAliasedConstructors_PreserveClrIdentity() {
        LiteralConstructionRuntimeParity.AssertMatches(`
using System;
public class P
{
    static int Object() => 7;
    static int String(char value, int count) => 6;
    static int IntPtr(long value) => 8;
    static int UIntPtr(ulong value) => 9;
    public static void Main()
    {
        Console.WriteLine(new object().GetType().FullName);
        Console.WriteLine(new string('k', 3));
        Console.WriteLine(new nint(1L).GetType().FullName);
        Console.WriteLine(new nuint(2UL).GetType().FullName);
    }
}`)
    }

    @Theory
    @InlineData("class", "method")
    @InlineData("struct", "method")
    @InlineData("class", "matching-method")
    @InlineData("struct", "matching-method")
    @InlineData("class", "property")
    @InlineData("struct", "property")
    @InlineData("class", "field")
    @InlineData("struct", "field")
    @InlineData("class", "local")
    @InlineData("struct", "local")
    @InlineData("class", "parameter")
    @InlineData("struct", "parameter")
    @InlineData("class", "type")
    @InlineData("class", "alias-local")
    @InlineData("class", "namespace-local")
    @InlineData("class", "namespace-type")
    @InlineData("class", "namespace-alias")
    @InlineData("class", "reused-alias")
    func StringConstructors_DoNotBindToVisibleHomonyms(owner string, shadow string) {
        let declaration = switch shadow {
            case "method": "static bool String(IComparable? value) => value is not null;"
            case "matching-method": "static string String(char[] value) => \"method\"; " +
                "static string String(char value, int count) => \"method\";"
            case "property": "static Func<char[], string> String => chars => \"callable\";"
            case "field": "static Func<char[], string> String = chars => \"callable\";"
            case "type": "public class String { public static int Value => 7; }"
            case "reused-alias": "static Func<char[], string> Text => chars => \"alias\"; " +
                "static Func<char[], string> String = chars => \"callable\";"
            case "namespace-type": "public class System { } static Func<char[], string> String = chars => \"callable\";"
            case "namespace-alias": "static Func<char[], string> String = chars => \"callable\";"
            default: ""
        }
        let parameters = if shadow == "parameter" {
            "Func<char[], string> String"
        } else {
            ""
        }
        let argument = if shadow == "parameter" {
            "chars => \"callable\""
        } else {
            ""
        }
        let local = switch shadow {
            case "local": "Func<char[], string> String = chars => \"callable\";"
            case "alias-local": "Func<char[], string> String = chars => \"callable\"; " +
                "Func<char[], string> SystemString = chars => \"alias\";"
            case "namespace-local": "Func<char[], string> String = chars => \"callable\"; int System = 7;"
            default: ""
        }
        let prefix = switch shadow {
            case "method": "String(new string(new[] { 'k', 'e', 'y' })).ToString()"
            case "matching-method": "String(new[] { 'x' })"
            case "type": "String.Value.ToString()"
            case "alias-local": "((SystemString))(new[] { 'x' })"
            case "namespace-local": "System.ToString()"
            case "reused-alias": "Text(new[] { 'x' })"
            default: "String(new[] { 'x' })"
        }
        let imports = switch shadow {
            case "reused-alias": "using Text = System.String;"
            case "namespace-alias": "using System = ShadowSystem; public class ShadowSystem { }"
            default: ""
        }
        let entryPoint = if owner == "struct" {
            " public static void Main() { global::System.Console.WriteLine(Run(" + argument + ")); } }"
        } else {
            " } public class Program { public static void Main() { global::System.Console.WriteLine(P.Run(" +
                argument +
                ")); } }"
        }
        let source = "using System; " +
            imports +
            " public " +
            owner +
            " P { " +
            declaration +
            " public static string Run(" +
            parameters +
            ") { " +
            local +
            " return " +
            prefix +
            " + \":\" + new string(new[] { 'k', 'e', 'y' }) + \":\" + " +
            "new string('!', 3) + \":\" + Make(); } " +
            "static string Make() => new('?', 2);" +
            entryPoint
        LiteralConstructionRuntimeParity.AssertMatches(source)
    }
}

internal shared class LiteralConstructionRuntimeParity {
    func AssertMatches(
        source string,
        verifyTranslation Action[string]? = nil,
        librarySource string? = nil,
        transform((string) -> string)? = nil,
        verifyIL bool = false,
        expectedOutput string? = nil,
        verifyAssembly Action[string]? = nil,
        nullableContextOptions NullableContextOptions = NullableContextOptions.Enable,
        emittedSource string? = nil
    ) {
        let tree = CSharpSyntaxTree.ParseText(source, CSharpParseOptions(LanguageVersion.Latest), path: "Probe.cs")
        let library = if librarySource != nil {
            CSharpCompilation.Create(
                "Library",
                []SyntaxTree{CSharpSyntaxTree.ParseText(librarySource, path: "Lib.cs")},
                CSharpProjectLoader.RuntimeReferences(),
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
            )
        } else {
            default(CSharpCompilation?)
        }
        var references = CSharpProjectLoader.RuntimeReferences().AsEnumerable()
        if library != nil {
            references = references.Append(library.ToMetadataReference())
        }
        let compilation = CSharpCompilation.Create(
            "Native",
            []SyntaxTree{tree},
            references,
            CSharpCompilationOptions(OutputKind.ConsoleApplication).WithNullableContextOptions(nullableContextOptions)
        )
        Assert.Empty(
            compilation
                .GetDiagnostics()
                .Where(
                    (diagnostic Diagnostic) ->
                    diagnostic.Severity == DiagnosticSeverity.Error
                )
        )
        let model = compilation.GetSemanticModel(tree)
        let context = TranslationContext(compilation, model, "Probe.cs")
        var printed = emittedSource ??
            GSharpPrinter.Print(
                CSharpToGSharpTranslator().TranslateDocument(LoadedDocument("Probe.cs", tree, model), context)
            )
        if transform != nil {
            let transformed = transform(printed)
            Assert.NotEqual(printed, transformed)
            printed = transformed
        }
        let directory = Path.Combine(
            AppContext.BaseDirectory,
            "literal-construction-parity",
            Guid.NewGuid().ToString("N")
        )
        Directory.CreateDirectory(directory)
        try {
            let libraryPath = Path.Combine(directory, "Library.dll")
            if library != nil {
                using let stream = File.Create(libraryPath)
                let result = library.Emit(stream)
                Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
            }
            let nativePath = Path.Combine(directory, "Native.dll")
            {
                using let stream = File.Create(nativePath)
                let result = compilation.Emit(stream)
                Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
            }
            File.WriteAllText(
                Path.Combine(directory, "Native.runtimeconfig.json"),
                `{"runtimeOptions":{"tfm":"net10.0","framework":{"name":"Microsoft.NETCore.App","version":"10.0.0"}}}`
            )
            let expected = RunDotnet([]string{nativePath})
            Assert.NotEmpty(expected)
            if expectedOutput != nil {
                Assert.Equal(Encoding.UTF8.GetBytes(expectedOutput), expected)
            }
            let gsPath = Path.Combine(directory, "Translated.gs")
            let translatedPath = Path.Combine(directory, "Translated.dll")
            File.WriteAllText(gsPath, printed)
            let compilerArguments = List[string]{
                FindCompiler(),
                "/target:exe",
                "/targetframework:net10.0",
                "/out:" + translatedPath,
                gsPath
            }
            if library != nil {
                let libraryTree = library.SyntaxTrees.Single()
                let libraryModel = library.GetSemanticModel(libraryTree)
                let libraryPrinted = GSharpPrinter.Print(
                    CSharpToGSharpTranslator().TranslateDocument(
                        LoadedDocument("Lib.cs", libraryTree, libraryModel),
                        TranslationContext(library, libraryModel, "Lib.cs")
                    )
                )
                verifyTranslation?.Invoke(libraryPrinted)
                let libraryGs = Path.Combine(directory, "Lib.gs")
                File.WriteAllText(libraryGs, libraryPrinted)
                RunDotnet(
                    []string{
                        FindCompiler(),
                        "/target:library",
                        "/targetframework:net10.0",
                        "/out:" + libraryPath,
                        libraryGs
                    },
                    libraryPrinted
                )
                compilerArguments.Add("/reference:" + libraryPath)
            }
            RunDotnet(compilerArguments.ToArray(), printed)
            verifyAssembly?.Invoke(translatedPath)
            if verifyIL {
                let verified = IlVerifyRunner().Verify(translatedPath)
                Assert.True(verified.Status == IlVerifyStatus.Passed, verified.Output)
                Assert.Empty(verified.Errors)
            }
            Assert.Equal(expected, RunDotnet([]string{translatedPath}, printed))
            verifyTranslation?.Invoke(printed)
        } finally {
            Directory.Delete(directory, recursive: true)
        }
    }

    internal func RunDotnet(arguments []string, printed string = "") []uint8 {
        let start = ProcessStartInfo("dotnet"){
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        }
        for argument in arguments {
            start.ArgumentList.Add(argument)
        }
        using let process = Process.Start(start) ?? throw InvalidOperationException("Could not start dotnet.")
        using let stdout = MemoryStream()
        let copyStdout = process.StandardOutput.BaseStream.CopyToAsync(stdout)
        let stderr = process.StandardError.ReadToEndAsync()
        if !process.WaitForExit(120000) {
            process.Kill(entireProcessTree: true)
            process.WaitForExit()
            Assert.Fail("dotnet process timed out.")
        }
        copyStdout.GetAwaiter().GetResult()
        let output = stdout.ToArray()
        let errors = stderr.GetAwaiter().GetResult()
        Assert.True(
            process.ExitCode == 0,
            "dotnet failed:\n" + Encoding.UTF8.GetString(output) + errors + "\n" + printed
        )
        return output
    }

    internal func FindCompiler() string {
        var directory DirectoryInfo? = DirectoryInfo(AppContext.BaseDirectory)
        while directory != nil {
            let candidate = Path.Combine(directory.FullName, "Compiler", "gsc.dll")
            if File.Exists(candidate) {
                return candidate
            }
            directory = directory.Parent
        }
        throw FileNotFoundException("Build gsc before running runtime parity tests.")
    }
}
