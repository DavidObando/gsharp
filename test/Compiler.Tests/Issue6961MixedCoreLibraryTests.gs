// <copyright file="Issue6961MixedCoreLibraryTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Compiler.Tests

import GSharp.Compiler
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Text.RegularExpressions
import Xunit

class Issue6961MixedCoreLibraryTests {
    @Theory
    @InlineData("mlc")
    @InlineData("handles")
    func DualCoreReferencesAreCheckedOnlyOnTheVisibleSurface(mode string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let pack = Path.Combine(AppContext.BaseDirectory, "net10-refpack", "ref", "net10.0")
        let references = Directory.GetFiles(pack, "*.dll")
        let library = Path.Combine(fixture.Directory, "Mixed.dll")
        let source = "Console.Write(Dual.Read())"
        EmitDualCoreContract(library, FieldAttributes.Private)
        Accept(mode, fixture.Directory, library, references, source, "42")
        EmitDualCoreContract(library, FieldAttributes.Assembly)
        Accept(mode, fixture.Directory, library, references, source, "42")
        EmitDualCoreContract(library, FieldAttributes.Assembly, friend: true)
        Reject(mode, fixture.Directory, library, references, source, "3,15")
        EmitDualCoreContract(library, FieldAttributes.Public)
        Reject(mode, fixture.Directory, library, references, source, "3,15")
    }

    @Theory
    @InlineData("mlc")
    @InlineData("handles")
    func RejectsUsedImplementationLibraryAgainstReferenceCore(mode string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let runtime = Path.GetDirectoryName(typeof(object).Assembly.Location)!!
        let pack = Path.Combine(AppContext.BaseDirectory, "net10-refpack", "ref", "net10.0")
        let implementation = Directory.GetFiles(runtime, "*.dll")
        let references = Directory.GetFiles(pack, "*.dll")
        let mixed = fixture.CompileCSharpAgainst(ContractSource, "Mixed", implementation)
        let normal = fixture.CompileCSharpAgainst(ContractSource, "Normal", references)

        let callback = `Console.Write(M.Async(async (n) -> Keys.Maybe(n), async (n) -> Keys.Maybe(0)).GetAwaiter().GetResult() == nil)

class Keys {
    shared {
        public func Maybe(n int32) string? -> n == 0 ? nil : "text"
    }
}
`
        Reject(mode, fixture.Directory, mixed, references, callback, "3,15")
        Reject(mode, fixture.Directory, mixed, references, `Console.Write(M.EV(M.MakeE()))`, "3,15")
        Reject(mode, fixture.Directory, mixed, references, `Console.Write(M.Arr()[1].X)`, "3,15")
        Reject(mode, fixture.Directory, mixed, references, `Console.Write(E.B)`, "3,15")
        Reject(mode, fixture.Directory, mixed, references, "@Plain\nclass Q {}", "3,2")
        Reject(mode, fixture.Directory, mixed, references, "@EnumArg(E.B)\nclass Q {}", "3,2")
        Reject(mode, fixture.Directory, mixed, references, "@assembly:Plain\nConsole.Write(42)", "3,11")
        Reject(mode, fixture.Directory, mixed, references, `func F(s S) {}
Console.Write(42)
`, "3,10")
        Reject(mode, fixture.Directory, mixed, references, `func First() { M.Arr() }
func Second() { M.Arr() }
M.Arr()
`, "3,16")

        Accept(mode, fixture.Directory, mixed, references, "Console.Write(42)", "42")
        Accept(mode, fixture.Directory, mixed, []string{}, callback, "True")
        Accept(mode, fixture.Directory, mixed, implementation, callback, "True")
        Accept(mode, fixture.Directory, normal, implementation, callback, "True")
        Accept(mode, fixture.Directory, normal, references, callback, "True")

        let good = Path.Combine(fixture.Directory, "Good.dll")
        EmitDualCoreContract(good, FieldAttributes.Private, optionalEnum: true)
        Reject(mode, fixture.Directory, mixed, references.Append(good).ToArray(), "Console.Write(Dual.Read(1))", "3,20")
        using let metadataMode = MetadataModel.Override(MetadataModel.Parse(mode))
        using let resolver = ReferenceResolver.WithReferences(references.Append(mixed))
        using let compilation = Compilation(resolver, SyntaxTree.Parse("import Contract\n@Plain\nclass Q {}")){
            IsLibrary = true
        }
        Assert.Equal("GS0658", Assert.Single(compilation.GetDiagnostics()).Id)
    }

    shared {
        private func EmitDualCoreContract(
            path string,
            visibility FieldAttributes,
            friend bool = false,
            optionalEnum bool = false
        ) {
            let md = MetadataBuilder()
            let emptyString = default(StringHandle)
            let emptyBlob = default(BlobHandle)
            let version = Version(10, 0, 0, 0)
            md.AddModule(
                0,
                md.GetOrAddString(Path.GetFileName(path)),
                md.GetOrAddGuid(Guid.NewGuid()),
                default(GuidHandle),
                default(GuidHandle)
            )
            let assembly = md.AddAssembly(
                md.GetOrAddString(Path.GetFileNameWithoutExtension(path)),
                version,
                emptyString,
                emptyBlob,
                default(AssemblyFlags),
                AssemblyHashAlgorithm.Sha1
            )
            let referenceCore = md.AddAssemblyReference(
                md.GetOrAddString("System.Runtime"),
                version,
                emptyString,
                md.GetOrAddBlob(Convert.FromHexString("B03F5F7F11D50A3A")),
                default(AssemblyFlags),
                emptyBlob
            )
            let systemNamespace = md.GetOrAddString("System")
            let objectType = md.AddTypeReference(referenceCore, systemNamespace, md.GetOrAddString("Object"))
            let firstField = MetadataTokens.FieldDefinitionHandle(1)
            let firstMethod = MetadataTokens.MethodDefinitionHandle(1)
            md.AddTypeDefinition(
                default(TypeAttributes),
                emptyString,
                md.GetOrAddString("<Module>"),
                default(EntityHandle),
                firstField,
                firstMethod
            )
            md.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Sealed | TypeAttributes.Abstract,
                md.GetOrAddString("Contract"),
                md.GetOrAddString("Dual"),
                objectType,
                firstField,
                firstMethod
            )
            let signature = BlobBuilder()
            if optionalEnum {
                let mixedRef = md.AddAssemblyReference(
                    md.GetOrAddString("Mixed"),
                    Version(0, 0, 0, 0),
                    emptyString,
                    emptyBlob,
                    default(AssemblyFlags),
                    emptyBlob
                )
                let enumRef = md.AddTypeReference(mixedRef, md.GetOrAddString("Contract"), md.GetOrAddString("E"))
                BlobEncoder(signature).MethodSignature().Parameters(
                    2,
                    (r ReturnTypeEncoder) -> r.Type().Int32(),
                    (p ParametersEncoder) -> {
                        p.AddParameter().Type().Int32()
                        p.AddParameter().Type().Type(enumRef, isValueType: true)
                    }
                )
                md.AddParameter(default(ParameterAttributes), md.GetOrAddString("a"), 1)
                md.AddConstant(
                    md.AddParameter(
                        ParameterAttributes.Optional | ParameterAttributes.HasDefault,
                        md.GetOrAddString("e"),
                        2
                    ),
                    1
                )
            } else {
                let implementationCore = md.AddAssemblyReference(
                    md.GetOrAddString("System.Private.CoreLib"),
                    version,
                    emptyString,
                    md.GetOrAddBlob(Convert.FromHexString("7CEC85D7BEA7798E")),
                    default(AssemblyFlags),
                    emptyBlob
                )
                let dateTime = md.AddTypeReference(implementationCore, systemNamespace, md.GetOrAddString("DateTime"))
                let fieldSignature = BlobBuilder()
                BlobEncoder(fieldSignature).FieldSignature().Type(dateTime, isValueType: true)
                md.AddFieldDefinition(
                    visibility | FieldAttributes.Static,
                    md.GetOrAddString("Value"),
                    md.GetOrAddBlob(fieldSignature)
                )
                BlobEncoder(signature).MethodSignature().Parameters(
                    0,
                    (r ReturnTypeEncoder) -> r.Type().Int32(),
                    (_ ParametersEncoder) -> { }
                )
            }
            if friend {
                let attr = md.AddTypeReference(
                    referenceCore,
                    md.GetOrAddString("System.Runtime.CompilerServices"),
                    md.GetOrAddString("InternalsVisibleToAttribute")
                )
                let attrSig = BlobBuilder()
                BlobEncoder(attrSig)
                    .MethodSignature(isInstanceMethod: true)
                    .Parameters(
                        1,
                        (r ReturnTypeEncoder) -> r.Void(),
                        (p ParametersEncoder) -> p.AddParameter().Type().String()
                    )
                let ctor = md.AddMemberReference(attr, md.GetOrAddString(".ctor"), md.GetOrAddBlob(attrSig))
                let value = BlobBuilder()
                value.WriteUInt16(1)
                value.WriteSerializedString("App")
                value.WriteUInt16(0)
                md.AddCustomAttribute(assembly, ctor, md.GetOrAddBlob(value))
            }
            let code = InstructionEncoder(BlobBuilder())
            code.LoadConstantI4(42)
            code.OpCode(ILOpCode.Ret)
            let bodies = BlobBuilder()
            let offset = MethodBodyStreamEncoder(bodies).AddMethodBody(code)
            md.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static,
                MethodImplAttributes.IL,
                md.GetOrAddString("Read"),
                md.GetOrAddBlob(signature),
                offset,
                MetadataTokens.ParameterHandle(1)
            )
            let image = BlobBuilder()
            let _ = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(md), bodies).Serialize(
                image
            )
            File.WriteAllBytes(path, image.ToArray())
        }

        private const ContractSource string = `#nullable enable
using System;
using System.Threading.Tasks;
namespace Contract {
    public enum E { A, B }
    public struct S { public int X; }
    [AttributeUsage(AttributeTargets.All, AllowMultiple = true)]
    public sealed class PlainAttribute : Attribute { }
    [AttributeUsage(AttributeTargets.All)]
    public sealed class EnumArgAttribute : Attribute { public EnumArgAttribute(E value) { } }
    public static class M {
        public static string EV(Enum e) => e.ToString();
        public static E MakeE() => E.B;
        public static S[] Arr() => new[] { new S { X = 1 }, new S { X = 42 } };
        public static Task<T> Async<T>(Func<int, Task<T>> left, Func<int, Task<T>> right) => right(42);
    }
}`

        private func Reject(
            mode string,
            directory string,
            library string,
            paths []string,
            source string,
            position string
        ) {
            let (image, status, stdout, stderr) = Compile(mode, directory, library, paths, source)
            let diagnostic = Assert.Single(
                Regex.Matches(stdout + stderr, `Probe\.gs\(([^\n]+)\): error (GS\d+): ([^\n]+)`)
            )
            Assert.NotEqual(0, status)
            Assert.Equal("GS0658", diagnostic.Groups[2].Value)
            Assert.StartsWith(position + ",", diagnostic.Groups[1].Value, StringComparison.Ordinal)
            Assert.Contains("'Mixed'", diagnostic.Groups[3].Value)
            Assert.Contains("'System.Private.CoreLib'", diagnostic.Groups[3].Value)
            Assert.Contains("reference pack or pass the implementation assemblies", diagnostic.Groups[3].Value)
            Assert.False(File.Exists(image))
        }

        private func Accept(
            mode string,
            directory string,
            library string,
            paths []string,
            source string,
            expected string
        ) {
            let (image, status, stdout, stderr) = Compile(mode, directory, library, paths, source)
            Assert.True(status == 0, stdout + stderr)
            let result = Run(mode, []string{image})
            Assert.True(result.ExitCode == 0, result.Stdout + result.Stderr)
            Assert.Equal(expected, result.Stdout)
        }

        private func Compile(mode string, directory string, library string, paths []string, source string)(
            Image string,
            ExitCode int32,
            Stdout string,
            Stderr string
        ) {
            let probe = Path.Combine(directory, "Probe.gs")
            let image = Path.Combine(directory, "App.dll")
            File.Delete(image)
            File.WriteAllText(probe, "import System\nimport Contract\n" + source)
            let args = List[string]{
                typeof(Program).Assembly.Location,
                probe,
                "/out:" + image,
                "/tfm:net10.0",
                "/assemblyname:App",
                "/r:" + library
            }
            args.AddRange(
                paths.OrderBy((path string) -> path, StringComparer.Ordinal).Select((path string) -> "/r:" + path)
            )
            let result = Run(mode, args)
            return (image, result.ExitCode, result.Stdout, result.Stderr)
        }

        private func Run(mode string, arguments IEnumerable[string])(ExitCode int32, Stdout string, Stderr string) {
            let start = ProcessStartInfo(Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") ?? "dotnet"){
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            }
            start.Environment["GSHARP_METADATA_MODEL"] = mode
            for argument in arguments {
                start.ArgumentList.Add(argument)
            }
            return IlVerifier.RunProcess(start, "mixed core library", 30_000)
        }
    }
}
