// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Emit
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Runtime.ExceptionServices
import Xunit

/// Verifies reflection and handle-backed C# 15 union metadata readers and ADR-0209 parity (#6366).
class UnionTypeMetadataTests {
    @Fact
    func ReflectionAndHandleBackedReaders_AgreeAcrossCSharp15AndCustomUnions() {
        using let workspace = TempWorkspace("union-meta-cs15")
        let libPath = workspace.CompileCSharp15(`#nullable enable
using System;
using System.Runtime.CompilerServices;

namespace UnionMeta6366 {
    public sealed record Cat(string Name);
    public sealed record Dog(string Name);

    public union Pet(Cat, Dog);
    public union Result<T, E>(T, E);
    public union MaybePet(Cat?, Dog);
    public union NullableIntOrStr(int?, string);

    [Union]
    public struct FastIntOrString {
        private readonly int _tag;
        private readonly int _intVal;
        private readonly string? _strVal;

        public FastIntOrString(int value) { _tag = 1; _intVal = value; _strVal = null; }
        public FastIntOrString(string value) { _tag = 2; _intVal = 0; _strVal = value; }

        public object? Value => _tag switch { 1 => _intVal, 2 => _strVal, _ => null };
        public bool HasValue => _tag != 0;
        public bool TryGetValue(out int value) { value = _intVal; return _tag == 1; }
        public bool TryGetValue(out string value) { value = _strVal!; return _tag == 2; }
    }

    [Union]
    public struct InParamUnion {
        public InParamUnion(in Guid value) => Value = value;
        public InParamUnion(string value) => Value = value;
        public object? Value { get; }
    }

    [Union]
    public struct ProviderStructUnion : ProviderStructUnion.IUnionMembers {
        private readonly object? _value;
        private ProviderStructUnion(object? value) => _value = value;
        public interface IUnionMembers {
            public static ProviderStructUnion Create(int value) => new ProviderStructUnion(value);
            public static ProviderStructUnion Create(string value) => new ProviderStructUnion(value);
            public object? Value { get; }
        }
        object? IUnionMembers.Value => _value;
    }

    [Union]
    public class ClassUnion {
        public ClassUnion(int value) => Value = value;
        public ClassUnion(string value) => Value = value;
        public object? Value { get; }
    }

    [Union]
    public class ProviderUnion<T> : ProviderUnion<T>.IUnionMembers {
        private object? _value;
        public interface IUnionMembers {
            public static ProviderUnion<T> Create(T value) => new ProviderUnion<T> { _value = value };
            public static ProviderUnion<T> Create(Exception value) => new ProviderUnion<T> { _value = value };
            public object? Value { get; }
        }
        object? IUnionMembers.Value => _value;
    }

    public interface IFactoryBase<TUnion, TCase> {
        public static TUnion Create(TCase value) => (TUnion)Activator.CreateInstance(typeof(TUnion), value)!;
        public object? Value { get; }
    }

    [Union]
    public class InheritedProviderUnion : InheritedProviderUnion.IUnionMembers {
        private readonly object? _value;
        public InheritedProviderUnion(int value) => _value = value;
        private InheritedProviderUnion(object? value) => _value = value;
        public interface IUnionMembers : IFactoryBase<InheritedProviderUnion, int> {
            public static InheritedProviderUnion Create(string value) => new InheritedProviderUnion(value);
        }
        object? IFactoryBase<InheritedProviderUnion, int>.Value => _value;
    }

    public class GenericTryGetBase<T> {
        protected object? _value;
        public object? Value => _value;
        public bool HasValue => _value != null;
        public bool TryGetValue(out T value) {
            if (_value is T typed) { value = typed; return true; }
            value = default!;
            return false;
        }
    }

    [Union]
    public class InheritedTryGetUnion : GenericTryGetBase<string> {
        public InheritedTryGetUnion(string s) { _value = s; }
        public InheritedTryGetUnion(int i) { _value = i; }
    }

    [Union]
    public struct ObsoleteWarningUnion {
        private readonly object? _value;
        [Obsolete("warning only", DiagnosticId = "CUSTOM001")]
        public ObsoleteWarningUnion(int value) => _value = value;
        public ObsoleteWarningUnion(string value) => _value = value;
        public object? Value => _value;
        [Obsolete("warning only", DiagnosticId = "CUSTOM002")]
        public bool TryGetValue(out int value) {
            if (_value is int i) { value = i; return true; }
            value = 0;
            return false;
        }
        [Obsolete("hard error", true)]
        public bool TryGetValue(out long value) {
            value = 0;
            return false;
        }
    }

    public class GenericValueBase<TVal, THas> {
        protected object? _value;
        public TVal Value => (TVal)_value!;
        public THas HasValue => (THas)(object)(_value != null);
    }

    [Union]
    public class InheritedGenericValueUnion : GenericValueBase<object?, bool> {
        public InheritedGenericValueUnion(int value) { _value = value; }
        public InheritedGenericValueUnion(string value) { _value = value; }
    }

    public interface IBridgeProvider<T> : InterfaceBridgedGenericUnion<T>.IUnionMembers { }

    [Union]
    public class InterfaceBridgedGenericUnion<T> : IBridgeProvider<T> {
        private readonly object? _value;
        private InterfaceBridgedGenericUnion(object? value) => _value = value;
        public interface IUnionMembers {
            public static InterfaceBridgedGenericUnion<T> Create(T value) => new InterfaceBridgedGenericUnion<T>(value);
            public static InterfaceBridgedGenericUnion<T> Create(string value) => new InterfaceBridgedGenericUnion<T>(value);
            public object? Value { get; }
        }
        public object? Value => _value;
    }

    public abstract class BaseBridgeProvider<T> : BaseBridgedGenericUnion<T>.IUnionMembers {
        protected object? _value;
        public object? Value => _value;
    }

    [Union]
    public class BaseBridgedGenericUnion<T> : BaseBridgeProvider<T> {
        private BaseBridgedGenericUnion(object? value) { _value = value; }
        public interface IUnionMembers {
            public static BaseBridgedGenericUnion<T> Create(T value) => new BaseBridgedGenericUnion<T>(value);
            public static BaseBridgedGenericUnion<T> Create(int value) => new BaseBridgedGenericUnion<T>(value);
            public object? Value { get; }
        }
    }

    public interface IReversedBridge<A, B> : ReversedBridgeGenericUnion<B, A>.IUnionMembers { }

    [Union]
    public class ReversedBridgeGenericUnion<T, U> : IReversedBridge<T, U> {
        private readonly object? _value;
        public ReversedBridgeGenericUnion(int value) => _value = value;
        private ReversedBridgeGenericUnion(object? value) => _value = value;
        public interface IUnionMembers {
            public static ReversedBridgeGenericUnion<T, U> Create(T value) => new ReversedBridgeGenericUnion<T, U>(value);
            public object? Value { get; }
        }
        public object? Value => _value;
    }

    public struct OnlyIUnion : IUnion {
        public OnlyIUnion(Cat c) => Value = c;
        public OnlyIUnion(Dog d) => Value = d;
        public object? Value { get; }
    }
}
`, "UnionMeta6366")

        let invalidLibPath = workspace.EmitMalformedUnionAssembly("UnionMetaInvalid6366")

        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences(
            []string{libPath, invalidLibPath}.Concat(workspace.Net11RefPaths).ToArray()
        )
        let imageSet = resolver.ImageSet!!

        // Full ADR-0209 comparison including Q2.union-type parity.
        let disagreements = MetadataModelComparison.CompareFixture(resolver, imageSet)
        Assert.True(disagreements.Count == 0, MetadataModelComparison.FormatReport(disagreements))

        AssertUnionPair(
            resolver,
            imageSet,
            "UnionMeta6366.Pet",
            usesProvider: false,
            hasValue: false,
            expectedCases: []string{"UnionMeta6366!UnionMeta6366.Cat", "UnionMeta6366!UnionMeta6366.Dog"},
            expectedTryGets: Array.Empty[string]()
        )
        AssertUnionPair(
            resolver,
            imageSet,
            "UnionMeta6366.Result`2",
            usesProvider: false,
            hasValue: false,
            expectedCases: []string{"!0", "!1"},
            expectedTryGets: Array.Empty[string]()
        )
        AssertUnionPair(
            resolver,
            imageSet,
            "UnionMeta6366.FastIntOrString",
            usesProvider: false,
            hasValue: true,
            expectedCases: []string{"System.Int32", "System.String"},
            expectedTryGets: []string{"System.Int32", "System.String"}
        )
        AssertUnionPair(
            resolver,
            imageSet,
            "UnionMeta6366.InParamUnion",
            usesProvider: false,
            hasValue: false,
            expectedCases: []string{"in:System.Runtime!System.Guid", "System.String"},
            expectedTryGets: Array.Empty[string]()
        )
        AssertUnionPair(
            resolver,
            imageSet,
            "UnionMeta6366.ProviderStructUnion",
            usesProvider: true,
            hasValue: false,
            expectedCases: []string{"System.Int32", "System.String"},
            expectedTryGets: Array.Empty[string]()
        )
        AssertUnionPair(
            resolver,
            imageSet,
            "UnionMeta6366.ClassUnion",
            usesProvider: false,
            hasValue: false,
            expectedCases: []string{"System.Int32", "System.String"},
            expectedTryGets: Array.Empty[string]()
        )
        AssertUnionPair(
            resolver,
            imageSet,
            "UnionMeta6366.ProviderUnion`1",
            usesProvider: true,
            hasValue: false,
            expectedCases: []string{"!0", "System.Runtime!System.Exception"},
            expectedTryGets: Array.Empty[string]()
        )
        AssertUnionPair(
            resolver,
            imageSet,
            "UnionMeta6366.InheritedProviderUnion",
            usesProvider: true,
            hasValue: false,
            expectedCases: []string{"System.Int32", "System.String"},
            expectedTryGets: Array.Empty[string]()
        )
        AssertUnionPair(
            resolver,
            imageSet,
            "UnionMeta6366.InheritedTryGetUnion",
            usesProvider: false,
            hasValue: true,
            expectedCases: []string{"System.Int32", "System.String"},
            expectedTryGets: []string{"System.String"}
        )
        AssertUnionPair(
            resolver,
            imageSet,
            "UnionMeta6366.ObsoleteWarningUnion",
            usesProvider: false,
            hasValue: false,
            expectedCases: []string{"System.Int32", "System.String"},
            expectedTryGets: []string{"System.Int32"}
        )
        AssertUnionPair(
            resolver,
            imageSet,
            "UnionMeta6366.InheritedGenericValueUnion",
            usesProvider: false,
            hasValue: true,
            expectedCases: []string{"System.Int32", "System.String"},
            expectedTryGets: Array.Empty[string]()
        )
        AssertUnionPair(
            resolver,
            imageSet,
            "UnionMeta6366.InterfaceBridgedGenericUnion`1",
            usesProvider: true,
            hasValue: false,
            expectedCases: []string{"!0", "System.String"},
            expectedTryGets: Array.Empty[string]()
        )
        AssertUnionPair(
            resolver,
            imageSet,
            "UnionMeta6366.BaseBridgedGenericUnion`1",
            usesProvider: true,
            hasValue: false,
            expectedCases: []string{"!0", "System.Int32"},
            expectedTryGets: Array.Empty[string]()
        )

        // ReversedBridgeGenericUnion<T, U> declares nested IUnionMembers but implements it with swapped <U, T> args,
        // so both reflection and handle-backed readers must reject it as a union.
        for invalidName in[]string{
            "UnionMeta6366.OnlyIUnion",
            "UnionMeta6366.Cat",
            "UnionMeta6366.ReversedBridgeGenericUnion`2",
            "UnionMetaInvalid6366.MissingMembersUnion",
            "UnionMetaInvalid6366.MissingValueUnion"
        } {
            let clr = ResolveClrType(resolver, invalidName)
            let meta = ResolveMetadataType(imageSet, invalidName)
            Assert.False(UnionTypeMetadata.IsUnionType(clr), "Expected reflection not-union for " + invalidName)
            Assert.False(UnionTypeMetadata.IsUnionType(meta), "Expected metadata not-union for " + invalidName)
        }
    }

    @Fact
    func TypeBuilderInstantiationAndMlcNullable_DoNotRaiseFirstChanceExceptions() {
        let asmBuilder = AssemblyBuilder.DefineDynamicAssembly(
            AssemblyName("UnionTypeBuilderProbe"),
            AssemblyBuilderAccess.Run
        )
        let modBuilder = asmBuilder.DefineDynamicModule("UnionTypeBuilderProbe")
        let openBuilder = modBuilder.DefineType("GenericHolder`1", TypeAttributes.Public | TypeAttributes.Class)
        let _ = openBuilder.DefineGenericParameters("T")
        let holderOfObject = openBuilder.MakeGenericType(typeof(object))
        let comparerOfHolder = typeof(IComparer[object]).GetGenericTypeDefinition().MakeGenericType(holderOfObject)

        let thrown = List[string]()
        let handler EventHandler[FirstChanceExceptionEventArgs] = (_ object?, e FirstChanceExceptionEventArgs) -> {
            if e.Exception is NotSupportedException {
                thrown.Add(e.Exception.GetType().Name)
            }
        }
        AppDomain.CurrentDomain.FirstChanceException += handler
        try {
            Assert.False(UnionTypeMetadata.IsUnionType(openBuilder))
            Assert.False(UnionTypeMetadata.IsUnionType(holderOfObject))
            Assert.False(UnionTypeMetadata.IsUnionType(comparerOfHolder))
            Assert.False(UnionTypeOperations.HasImplicitClrUnionConversion(typeof(object), holderOfObject))
            Assert.False(UnionTypeOperations.HasImplicitClrUnionConversion(typeof(IComparer[object]), comparerOfHolder))
        } finally {
            AppDomain.CurrentDomain.FirstChanceException -= handler
        }
        Assert.Empty(thrown)
    }

    private func AssertUnionPair(
        resolver ReferenceResolver,
        imageSet ReferenceImageSet,
        fullName string,
        usesProvider bool,
        hasValue bool,
        expectedCases []string,
        expectedTryGets []string
    ) {
        let clr = ResolveClrType(resolver, fullName)
        let meta = ResolveMetadataType(imageSet, fullName)
        Assert.True(UnionTypeMetadata.TryGetUnionInfo(clr, out var clrInfo), "Expected reflection union: " + fullName)
        Assert.True(UnionTypeMetadata.TryGetUnionInfo(meta, out var metaInfo), "Expected metadata union: " + fullName)

        Assert.Equal(usesProvider, clrInfo.UsesMemberProvider)
        Assert.Equal(usesProvider, metaInfo.UsesMemberProvider)
        Assert.Equal(hasValue, clrInfo.HasValueGetter != nil)
        Assert.Equal(hasValue, metaInfo.HasValueProperty)

        let actualClrCases = clrInfo
            .CreationMembers
            .Select(
                (m UnionTypeMetadata.ReflectionUnionCreationMember) -> if m.IsInParameter {
                    "in:" + m.ParameterTypeKey
                } else {
                    m.ParameterTypeKey
                }
            )
            .ToArray()
        let actualMetaCases = metaInfo
            .CreationMembers
            .Select(
                (m UnionTypeMetadata.MetadataUnionCreationMember) -> if m.IsInParameter {
                    "in:" + m.ParameterTypeKey
                } else {
                    m.ParameterTypeKey
                }
            )
            .ToArray()
        Assert.Equal(expectedCases, actualClrCases)
        Assert.Equal(expectedCases, actualMetaCases)

        let actualClrTryGets = clrInfo
            .TryGetValueMethods
            .Select((m UnionTypeMetadata.ReflectionUnionTryGetMethod) -> m.OutPointeeTypeKey)
            .ToArray()
        let actualMetaTryGets = metaInfo
            .TryGetValueMethods
            .Select((m UnionTypeMetadata.MetadataUnionTryGetMethod) -> m.OutPointeeTypeKey)
            .ToArray()
        Assert.Equal(expectedTryGets, actualClrTryGets)
        Assert.Equal(expectedTryGets, actualMetaTryGets)
    }

    private func ResolveClrType(resolver ReferenceResolver, fullName string) Type {
        Assert.True(resolver.TryResolveType(fullName, requireExternalVisibility: false, out var type))
        Assert.NotNull(type)
        return type
    }

    private func ResolveMetadataType(imageSet ReferenceImageSet, fullName string) MetadataTypeSymbol {
        for module in imageSet.Modules {
            if module.TryGetDefinition(fullName, out var handle) {
                return module.GetTypeSymbol(handle)
            }
        }
        throw InvalidOperationException("Type not found in image set: " + fullName)
    }

    private class TempWorkspace : IDisposable {
        internal init(prefix string) {
            DirectoryPath = Path.Combine(
                Path.GetTempPath(),
                "gsharp-union-meta-" + prefix + "-" + Guid.NewGuid().ToString("N")
            )
            Directory.CreateDirectory(DirectoryPath)
            Net11RefPaths = LocateNet11ReferencePaths()
            CscPath = LocateNet11CscDll()
        }

        internal prop DirectoryPath string
        internal prop Net11RefPaths []string
        internal prop CscPath string

        internal func CompileCSharp15(source string, assemblyName string) string ->
        CompileCSharp(source, assemblyName, langVersion: "15")

        internal func CompileCSharp(source string, assemblyName string, langVersion string) string {
            let sourcePath = Path.Combine(DirectoryPath, assemblyName + ".cs")
            let outputPath = Path.Combine(DirectoryPath, assemblyName + ".dll")
            let rspPath = Path.Combine(DirectoryPath, assemblyName + ".rsp")
            File.WriteAllText(sourcePath, source)
            let lines = List[string]{
                "-target:library",
                "-langversion:" + langVersion,
                "-nullable:enable",
                "-deterministic",
                "-out:\"" + outputPath + "\""
            }
            for refPath in Net11RefPaths {
                lines.Add("-r:\"" + refPath + "\"")
            }
            lines.Add("\"" + sourcePath + "\"")
            File.WriteAllLines(rspPath, lines)
            let info = ProcessStartInfo("dotnet", "exec \"" + CscPath + "\" @\"" + rspPath + "\""){
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true
            }
            using let process = Process.Start(info)!!
            let stdout = process.StandardOutput.ReadToEnd()
            let stderr = process.StandardError.ReadToEnd()
            process.WaitForExit()
            Assert.True(process.ExitCode == 0, "csc failed:\n" + stdout + stderr)
            return outputPath
        }

        internal func EmitMalformedUnionAssembly(assemblyName string) string {
            let outputPath = Path.Combine(DirectoryPath, assemblyName + ".dll")
            let metadata = MetadataBuilder()
            let ilStream = BlobBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString(assemblyName + ".dll"),
                metadata.GetOrAddGuid(Guid.Parse("33333333-4444-5555-6666-777777777777")),
                default(GuidHandle),
                default(GuidHandle)
            )
            metadata.AddAssembly(
                metadata.GetOrAddString(assemblyName),
                Version(1, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                AssemblyHashAlgorithm.Sha1
            )
            let sysRuntimeRef = metadata.AddAssemblyReference(
                metadata.GetOrAddString("System.Runtime"),
                Version(11, 0, 0, 0),
                default(StringHandle),
                metadata.GetOrAddBlob([]uint8{0xb0, 0x3f, 0x5f, 0x7f, 0x11, 0xd5, 0x0a, 0x3a}),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let objRef = metadata.AddTypeReference(
                sysRuntimeRef,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )
            let valTypeRef = metadata.AddTypeReference(
                sysRuntimeRef,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("ValueType")
            )
            let unionAttrRef = metadata.AddTypeReference(
                sysRuntimeRef,
                metadata.GetOrAddString("System.Runtime.CompilerServices"),
                metadata.GetOrAddString("UnionAttribute")
            )
            let voidCtorSig = BlobBuilder()
            BlobEncoder(voidCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (_ ParametersEncoder) -> { }
            )
            let voidCtorSigHandle = metadata.GetOrAddBlob(voidCtorSig)
            let unionAttrCtorRef = metadata.AddMemberReference(
                unionAttrRef,
                metadata.GetOrAddString(".ctor"),
                voidCtorSigHandle
            )
            let intCtorSig = BlobBuilder()
            BlobEncoder(intCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (ps ParametersEncoder) -> ps.AddParameter().Type().Int32()
                )
            let intCtorSigHandle = metadata.GetOrAddBlob(intCtorSig)
            let emptyAttrVal = metadata.GetOrAddBlob([]uint8{1, 0, 0, 0})

            // <Module>
            metadata.AddTypeDefinition(
                default(TypeAttributes),
                default(StringHandle),
                metadata.GetOrAddString("<Module>"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )

            // MissingMembersUnion: [Union] struct with neither Value nor single-param ctors.
            let missingMembersType = metadata.AddTypeDefinition(
                TypeAttributes.Public |
                    TypeAttributes.Sealed |
                    TypeAttributes.SequentialLayout |
                    TypeAttributes.AnsiClass |
                    TypeAttributes.BeforeFieldInit,
                metadata.GetOrAddString(assemblyName),
                metadata.GetOrAddString("MissingMembersUnion"),
                valTypeRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddCustomAttribute(missingMembersType, unionAttrCtorRef, emptyAttrVal)

            // MissingValueUnion: [Union] struct with a single-param ctor(int) but no Value property.
            let il = InstructionEncoder(BlobBuilder())
            il.OpCode(ILOpCode.Ret)
            let bodyOffset = MethodBodyStreamEncoder(ilStream).AddMethodBody(il)
            let ctorHandle = metadata.AddMethodDefinition(
                MethodAttributes.Public |
                    MethodAttributes.HideBySig |
                    MethodAttributes.SpecialName |
                    MethodAttributes.RTSpecialName,
                MethodImplAttributes.IL | MethodImplAttributes.Managed,
                metadata.GetOrAddString(".ctor"),
                intCtorSigHandle,
                bodyOffset,
                MetadataTokens.ParameterHandle(1)
            )
            let missingValueType = metadata.AddTypeDefinition(
                TypeAttributes.Public |
                    TypeAttributes.Sealed |
                    TypeAttributes.SequentialLayout |
                    TypeAttributes.AnsiClass |
                    TypeAttributes.BeforeFieldInit,
                metadata.GetOrAddString(assemblyName),
                metadata.GetOrAddString("MissingValueUnion"),
                valTypeRef,
                MetadataTokens.FieldDefinitionHandle(1),
                ctorHandle
            )
            metadata.AddCustomAttribute(missingValueType, unionAttrCtorRef, emptyAttrVal)

            // Keep objRef referenced cleanly.
            let _ = objRef

            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                ilStream
            )
            let peBlob = BlobBuilder()
            peBuilder.Serialize(peBlob)
            using let fs = File.Create(outputPath)
            peBlob.WriteContentTo(fs)
            return outputPath
        }

        func Dispose() {
            try {
                if Directory.Exists(DirectoryPath) {
                    Directory.Delete(DirectoryPath, recursive: true)
                }
            } catch {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }

        shared {
            private func CandidateDotnetRoots() List[string] {
                let candidates = List[string]()
                let dotnetRoot = Environment.GetEnvironmentVariable("DOTNET_ROOT")
                if !string.IsNullOrEmpty(dotnetRoot) {
                    candidates.Add(dotnetRoot)
                }
                let processPath = Environment.ProcessPath
                if !string.IsNullOrEmpty(processPath) {
                    let processDir = Path.GetDirectoryName(processPath)
                    if !string.IsNullOrEmpty(processDir) {
                        candidates.Add(processDir)
                    }
                }
                candidates.Add("/usr/local/share/dotnet")
                candidates.Add("/opt/homebrew/Cellar/dotnet/11.0.100/libexec")
                candidates.Add("/usr/share/dotnet")
                return candidates
            }

            private func LocateNet11ReferencePaths() []string {
                for root in CandidateDotnetRoots() {
                    let packRoot = Path.Combine(root, "packs", "Microsoft.NETCore.App.Ref")
                    if !Directory.Exists(packRoot) {
                        continue
                    }
                    for dir in Directory
                        .GetDirectories(packRoot, "11.*")
                        .OrderByDescending((d string) -> d, StringComparer.Ordinal) {
                        let refDir = Path.Combine(dir, "ref", "net11.0")
                        if Directory.Exists(refDir) {
                            return Directory.GetFiles(refDir, "*.dll")
                        }
                    }
                }
                throw InvalidOperationException("Could not locate .NET 11 reference assemblies.")
            }

            private func LocateNet11CscDll() string {
                for root in CandidateDotnetRoots() {
                    let sdkRoot = Path.Combine(root, "sdk")
                    if !Directory.Exists(sdkRoot) {
                        continue
                    }
                    for dir in Directory
                        .GetDirectories(sdkRoot, "11.*")
                        .OrderByDescending((d string) -> d, StringComparer.Ordinal) {
                        let csc = Path.Combine(dir, "Roslyn", "bincore", "csc.dll")
                        if File.Exists(csc) {
                            return csc
                        }
                    }
                }
                throw InvalidOperationException("Could not locate .NET 11 csc.dll.")
            }
        }
    }
}
