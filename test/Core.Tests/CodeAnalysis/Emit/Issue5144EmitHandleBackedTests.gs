// <copyright file="Issue5144EmitHandleBackedTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.Tests
import GSharp.Tests
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Security.Cryptography
import System.Text
import System.Text.RegularExpressions
import Xunit

/// ADR-0209 PR 6j (#5144): source-level `.ClrType` regression guard across all files in
/// `src/Core/CodeAnalysis/Emit/`, unsigned framework-spoof rejection, shared generic DAG
/// linear-time safety, handle-backed Emit query verification, and `mlc`/`handles` PE parity.
open class Issue5144EmitHandleBackedTests {
    // -------------------------------------------------------------------------
    // 1. Source-level regression guard: 0 `.ClrType` / `ClrType:` code reads
    //    across every `.gs` file in `src/Core/CodeAnalysis/Emit/`
    // -------------------------------------------------------------------------

    @Fact
    func No_ClrType_References_In_All_Emit_Files() {
        let emitDir = Path.Combine(TestSource.Root, "src", "Core", "CodeAnalysis", "Emit")
        let files = Directory
            .GetFiles(emitDir, "*.gs", SearchOption.AllDirectories)
            .OrderBy((p string) -> p, StringComparer.Ordinal)
            .ToArray()

        Assert.True(files.Length >= 66, "Expected at least 66 Emit .gs files, found ${files.Length}.")

        let offenders = List[string]()
        for file in files {
            Assert.True(File.Exists(file), "Expected source file not found: $file")
            ScanFileForClrType(file, offenders)
        }

        if offenders.Count > 0 {
            let sb = StringBuilder()
            sb.AppendLine(
                "ADR-0209 PR 6j regression: found ${offenders.Count} `ClrType` code reference(s) in src/Core/CodeAnalysis/Emit/:"
            )
            for offender in offenders {
                sb.AppendLine("  $offender")
            }
            Assert.Fail(sb.ToString())
        }
    }

    // -------------------------------------------------------------------------
    // 2. Unsigned framework-name spoof rejection
    // -------------------------------------------------------------------------

    @Fact
    func EmitMetadataHelpers_Rejects_Unsigned_Framework_Spoof_Types() {
        using let spoofFixture = CSharpFixture(
            "namespace System {\n" +
                "    public class ValueType {}\n" +
                "    public class Type {}\n" +
                "    public struct ValueTuple<T1, T2> { public T1 Item1; public T2 Item2; }\n" +
                "    public delegate TResult Func<in T, out TResult>(T arg);\n" +
                "}\n" +
                "namespace System.Threading {\n" +
                "    public struct CancellationToken {}\n" +
                "}\n" +
                "namespace System.Threading.Tasks {\n" +
                "    public struct ValueTask {}\n" +
                "}\n" +
                "namespace System.Collections.Generic {\n" +
                "    public interface IEnumerable<out T> {}\n" +
                "    public interface IAsyncEnumerable<out T> {}\n" +
                "    public sealed class FakeSeq<T> : IEnumerable<T>, IAsyncEnumerable<T> {}\n" +
                "}\n",
            assemblyName: "System.Runtime.Spoof5144"
        )

        using let override_ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{spoofFixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let spoofMod = set.Modules.Single((m MetadataModule) -> m.Identity.Name == "System.Runtime.Spoof5144")

        // Real authenticated BCL types pass.
        let realValueTask = RequireType(coreLib, "System.Threading.Tasks.ValueTask")
        let realCancellationToken = RequireType(coreLib, "System.Threading.CancellationToken")
        let realValueType = RequireType(coreLib, "System.ValueType")
        let realSystemType = RequireType(coreLib, "System.Type")
        let realEnumerableDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
        let realAsyncEnumerableDef = RequireType(coreLib, "System.Collections.Generic.IAsyncEnumerable`1")
        let realValueTuple2Def = RequireType(coreLib, "System.ValueTuple`2")
        let realListDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let realDateTime = RequireType(coreLib, "System.DateTime")

        let realListDt = set.GetConstructed(realListDef, ImmutableArray.Create[TypeSymbol](realDateTime))
        let realAsyncEnumDt = set.GetConstructed(
            realAsyncEnumerableDef,
            ImmutableArray.Create[TypeSymbol](realDateTime)
        )
        let realTuple2 = set.GetConstructed(
            realValueTuple2Def,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, realDateTime)
        )

        Assert.True(EmitMetadataHelpers.IsAuthenticatedBclType(realValueTask, "System.Threading.Tasks.ValueTask"))
        Assert.True(
            EmitMetadataHelpers.IsAuthenticatedBclType(realCancellationToken, "System.Threading.CancellationToken")
        )
        Assert.True(EmitMetadataHelpers.IsAuthenticatedBclType(realValueType, "System.ValueType"))
        Assert.True(EmitMetadataHelpers.IsAuthenticatedBclSystemType(realSystemType))
        Assert.True(EmitMetadataHelpers.IsAuthenticatedArrayVectorGenericInterface(realEnumerableDef))
        Assert.True(EmitMetadataHelpers.TryGetHandleBackedSequenceElementType(realListDt, out var realSeqElem))
        Assert.Equal(realDateTime, realSeqElem)
        Assert.True(
            EmitMetadataHelpers.TryGetHandleBackedAsyncSequenceElementType(realAsyncEnumDt, out var realAsyncElem)
        )
        Assert.Equal(realDateTime, realAsyncElem)
        Assert.True(EmitMetadataHelpers.TryGetHandleBackedValueTupleElements(realTuple2, out var realTupleElems))
        Assert.Equal(2, realTupleElems.Length)
        Assert.Equal(realDateTime, realTupleElems[1])

        // Unsigned spoofed types with identical System.* names MUST be rejected.
        let spoofValueTask = RequireType(spoofMod, "System.Threading.Tasks.ValueTask")
        let spoofCancellationToken = RequireType(spoofMod, "System.Threading.CancellationToken")
        let spoofValueType = RequireType(spoofMod, "System.ValueType")
        let spoofSystemType = RequireType(spoofMod, "System.Type")
        let spoofEnumerableDef = RequireType(spoofMod, "System.Collections.Generic.IEnumerable`1")
        let spoofAsyncEnumerableDef = RequireType(spoofMod, "System.Collections.Generic.IAsyncEnumerable`1")
        let spoofValueTuple2Def = RequireType(spoofMod, "System.ValueTuple`2")
        let spoofSeqDef = RequireType(spoofMod, "System.Collections.Generic.FakeSeq`1")

        let spoofSeqDt = set.GetConstructed(spoofSeqDef, ImmutableArray.Create[TypeSymbol](realDateTime))
        let spoofAsyncDt = set.GetConstructed(spoofAsyncEnumerableDef, ImmutableArray.Create[TypeSymbol](realDateTime))
        let spoofTuple2 = set.GetConstructed(
            spoofValueTuple2Def,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, realDateTime)
        )

        Assert.False(EmitMetadataHelpers.IsAuthenticatedBclType(spoofValueTask, "System.Threading.Tasks.ValueTask"))
        Assert.False(
            EmitMetadataHelpers.IsAuthenticatedBclType(spoofCancellationToken, "System.Threading.CancellationToken")
        )
        Assert.False(EmitMetadataHelpers.IsAuthenticatedBclType(spoofValueType, "System.ValueType"))
        Assert.False(EmitMetadataHelpers.IsAuthenticatedBclSystemType(spoofSystemType))
        Assert.False(EmitMetadataHelpers.IsAuthenticatedArrayVectorGenericInterface(spoofEnumerableDef))
        Assert.False(EmitMetadataHelpers.TryGetHandleBackedSequenceElementType(spoofSeqDt, out _))
        Assert.False(EmitMetadataHelpers.TryGetHandleBackedAsyncSequenceElementType(spoofAsyncDt, out _))
        Assert.False(EmitMetadataHelpers.TryGetHandleBackedValueTupleElements(spoofTuple2, out _))
    }

    // -------------------------------------------------------------------------
    // 3. Shared 30-level Pair[P, P] DAG linear-time safety
    // -------------------------------------------------------------------------

    @Fact
    func ArgIsSymbolicUserDefined_SharedGenericDag_CompletesInLinearTime() {
        using let override_ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.Default()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let kvpDef = RequireType(coreLib, "System.Collections.Generic.KeyValuePair`2")
        let dateTime = RequireType(coreLib, "System.DateTime")

        // 30-level shared DAG = 2^30 (>1e9) expanded paths, only 31 distinct symbol nodes.
        var nonUserDag TypeSymbol = dateTime
        for var i = 0; i < 30; i++ {
            nonUserDag = set.GetConstructed(kvpDef, ImmutableArray.Create[TypeSymbol](nonUserDag, nonUserDag))
        }

        let userLeaf = StructSymbol(
            "UserLeaf5144",
            ImmutableArray[FieldSymbol].Empty,
            Accessibility.Public,
            nil,
            "Dag5144",
            false,
            false,
            true,
            ImmutableArray[ParameterSymbol].Empty,
            false,
            nil
        )
        let importCtx = CompilationImportContext(set, "Dag5144")
        var userDag TypeSymbol = userLeaf
        for var i = 0; i < 30; i++ {
            userDag = importCtx.GetConstructed(kvpDef, ImmutableArray.Create[TypeSymbol](userDag, userDag))
        }

        // ADR-0238: an exponential walk of the 2^30-leaf DAG never finishes; the guard stops it.
        CompilerEventRecorder.RunWithinHangGuard(
            "30-level shared Pair[P, P] DAG walk",
            () -> {
                let nonUserResult = ReflectionMetadataEmitter.ArgIsSymbolicUserDefined(nonUserDag)
                let userResult = ReflectionMetadataEmitter.ArgIsSymbolicUserDefined(userDag)

                Assert.False(nonUserResult)
                Assert.True(userResult)
            }
        )
    }

    // -------------------------------------------------------------------------
    // 4. Direct handle-backed Emit metadata queries & NullableFlagsBuilder
    // -------------------------------------------------------------------------

    @Fact
    func EmitMetadataHelpers_And_NullableFlagsBuilder_Handle_MetadataSymbols_Without_ClrType() {
        using let override_ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.Default()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let dayOfWeek = RequireType(coreLib, "System.DayOfWeek")
        let dateTime = RequireType(coreLib, "System.DateTime")
        let readOnlySpanDef = RequireType(coreLib, "System.ReadOnlySpan`1")
        let dictDef = RequireType(coreLib, "System.Collections.Generic.Dictionary`2")
        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let isExternalInit = RequireType(coreLib, "System.Runtime.CompilerServices.IsExternalInit")
        let readOnlySpanChar = set.GetConstructed(readOnlySpanDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Char))

        Assert.Null(dayOfWeek.ClrType)
        Assert.Null(dateTime.ClrType)
        Assert.Null(readOnlySpanChar.ClrType)

        Assert.True(EmitMetadataHelpers.IsEnumType(dayOfWeek))
        Assert.False(EmitMetadataHelpers.IsEnumType(dateTime))
        Assert.True(EmitMetadataHelpers.IsByRefLike(readOnlySpanChar))
        Assert.False(EmitMetadataHelpers.IsByRefLike(dateTime))
        Assert.True(EmitMetadataHelpers.IsImportedOrBuiltInValueType(dateTime))
        Assert.True(EmitMetadataHelpers.IsImportedOrBuiltInValueType(dayOfWeek))
        Assert.False(EmitMetadataHelpers.IsImportedOrBuiltInValueType(TypeSymbol.String))

        // Vector MetadataArrayTypeSymbol sequence element extraction.
        let mdArrDt = MetadataArrayTypeSymbol(dateTime, isVector: true, ownerImageSet: set)
        Assert.True(EmitMetadataHelpers.TryGetHandleBackedSequenceElementType(mdArrDt, out var arrElem))
        Assert.Equal(dateTime, arrElem)

        // NullableFlagsBuilder over handle-backed constructed generics, arrays, modifiers, and Nullable<DateTime>.
        let listOfNullableString = set.GetConstructed(
            listDef,
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(TypeSymbol.String))
        )
        let dictSym = set.GetConstructed(
            dictDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String, listOfNullableString)
        )
        let modifiedDict = MetadataModifiedTypeSymbol(
            dictSym,
            ImmutableArray.Create(MetadataCustomModifier(isExternalInit, isRequired: false))
        )
        let dictFlags = NullableFlagsBuilder.Build(modifiedDict)
        Assert.Equal([]uint8{1, 1, 1, 2}, dictFlags.ToArray())

        // Nullable<DateTime> (handle-backed value-type nullable) produces empty flags (transparent value type).
        let nullableDt = NullableTypeSymbol.Get(dateTime)
        Assert.Empty(NullableFlagsBuilder.Build(nullableDt))

        // MetadataFunctionPointerTypeSymbol emits oblivious placeholder + return + param flags.
        let mdFnPtr = MetadataFunctionPointerTypeSymbol(
            SignatureHeader(SignatureKind.Method, SignatureCallingConvention.Default, SignatureAttributes.None),
            requiredParameterCount: 1,
            NullableTypeSymbol.Get(TypeSymbol.String),
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
            ownerImageSet: set
        )
        Assert.Equal([]uint8{0, 2, 1}, NullableFlagsBuilder.Build(mdFnPtr).ToArray())
    }

    // -------------------------------------------------------------------------
    // 5. End-to-end byte-for-byte SHA-256 parity across all migrated Emit paths
    // -------------------------------------------------------------------------

    @Fact
    func EndToEnd_AllMigratedEmitSubsystems_ByteIdentical_Mlc_And_Handles() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "using System.Collections.Generic;\n" +
                "namespace EmitParity5144 {\n" +
                "    public enum TagKind : byte { Alpha = 1, Beta = 2 }\n" +
                "    [AttributeUsage(AttributeTargets.All, AllowMultiple = true)]\n" +
                "    public class ImportedMetaAttribute : Attribute {\n" +
                "        public string Label { get; set; } = \"\";\n" +
                "        public TagKind Kind { get; set; }\n" +
                "        public Type? Target { get; set; }\n" +
                "        public ImportedMetaAttribute(TagKind kind, Type target, object? boxed = null) {}\n" +
                "    }\n" +
                "    public interface INamedSource<T> : IDisposable {\n" +
                "        T CurrentItem { get; }\n" +
                "        int CompareItem(T item);\n" +
                "    }\n" +
                "    public class BaseRecordLike {\n" +
                "        public string Origin { get; }\n" +
                "        public BaseRecordLike() { Origin = \"base\"; }\n" +
                "        protected BaseRecordLike(BaseRecordLike other) { Origin = other.Origin; }\n" +
                "    }\n" +
                "}\n",
            assemblyName: "EmitParity5144Lib"
        )

        let source = `package P5144

import System
import System.Collections.Generic
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks
import EmitParity5144

@assembly: ImportedMeta(TagKind.Alpha, typeof(DateTime?), Label = "asm", Kind = TagKind.Beta, Target = typeof(string))

public class CustomNoteAttribute : ImportedMetaAttribute {
    public init(kind TagKind, target Type) : base(kind, target) {}
}

public interface IExtendedSource : INamedSource[DateTime] {
    func Extra() string;
}

@ImportedMeta(TagKind.Beta, typeof(DateTime?), TagKind.Alpha, Label = "cls")
@CustomNote(TagKind.Alpha, typeof(DateTime), Label = "derived")
public class ParityHost : BaseRecordLike, INamedSource[DateTime], IComparable[int32], IEquatable[string] {
    public prop CurrentItem DateTime {
        get {
            return DateTime.MinValue
        }
    }

    public func CompareItem(item DateTime) int32 {
        return item.CompareTo(DateTime.MinValue)
    }

    public func Dispose() {}

    private func (IComparable[int32]) CompareTo(other int32) int32 {
        return other
    }

    public func Equals(other string?) bool {
        return other != nil
    }

    public func NullableAndTypeOf(dt DateTime?, a int32?) Type {
        let unwrapped DateTime = dt ?? DateTime.MinValue
        let checkedDt = dt!!
        let widened int64? = a
        let _ = unwrapped.Ticks + checkedDt.Ticks + (widened ?? int64(0))
        return typeof(DateTime?)
    }

    public func GenericMap(items Dictionary[string, List[string?]]) []string? {
        return []string?{nil}
    }

    public func SyncDates(seed DateTime) sequence[DateTime] {
        yield seed
    }

    public func SyncNullableDates(seed DateTime?) sequence[DateTime?] {
        yield seed
    }

    public async func AsyncDates(seed DateTime, @EnumeratorCancellation ct CancellationToken) async sequence[DateTime] {
        await Task.Yield()
        yield seed
    }

    public async func AsyncValueTaskWork() ValueTask {
        await Task.Yield()
    }

    public func SpawnGo() {
        go this.AsyncValueTaskWork()
    }

    public func InferSequence[T](items sequence[T]) T {
        for item in items {
            return item
        }
        return default(T)
    }

    public func CallInferred(list List[DateTime]) DateTime {
        return this.InferSequence(list)
    }
}

public class InitHolder {
    shared {
        @ModuleInitializer
        public func Init() {}
    }
}
`
        let witnessSource = source.Replace("Label = \"cls\"", "Label = \"mutated\"")
        let (mlcBytes, handlesBytes) = AssertMlcHandlesByteParity(
            fixture.AssemblyPath,
            source,
            witnessSource,
            "Issue5144EmitParity"
        )

        // Verify typeof(DateTime?) emitted a System.Nullable`1<DateTime> TypeSpec in handles mode.
        using let pe = PEReader(ImmutableArray.Create(handlesBytes))
        let reader = pe.GetMetadataReader()
        var foundNullableDateTimeSpec = false
        for specHandle in reader.GetTableRowCount(TableIndex.TypeSpec) > 0 ? Enumerable.Range(
            1,
            reader.GetTableRowCount(TableIndex.TypeSpec)
        ) : Enumerable
            .Empty[int32]() {
            let ts = reader.GetTypeSpecification(MetadataTokens.TypeSpecificationHandle(specHandle))
            var br = reader.GetBlobReader(ts.Signature)
            if br.RemainingBytes > 2 && br.ReadSignatureTypeCode() == SignatureTypeCode.GenericTypeInstance {
                let _ = br.ReadSignatureTypeCode()
                let openHandle = br.ReadTypeHandle()
                if openHandle.Kind == HandleKind.TypeReference {
                    let openRef = reader.GetTypeReference(TypeReferenceHandle(openHandle))
                    if reader.GetString(openRef.Name) == "Nullable`1" {
                        let argCount = br.ReadCompressedInteger()
                        if argCount == 1 && br.ReadSignatureTypeCode() == SignatureTypeCode.TypeHandle {
                            let argHandle = br.ReadTypeHandle()
                            if argHandle.Kind == HandleKind.TypeReference {
                                let argRef = reader.GetTypeReference(TypeReferenceHandle(argHandle))
                                if reader.GetString(argRef.Name) == "DateTime" {
                                    foundNullableDateTimeSpec = true
                                    break
                                }
                            }
                        }
                    }
                }
            }
        }
        Assert.True(foundNullableDateTimeSpec, "Expected TypeSpec for System.Nullable`1<System.DateTime>.")
        Assert.Equal(mlcBytes.Length, handlesBytes.Length)
    }

    // -------------------------------------------------------------------------
    // 6. PR #6539 review regression: 8-element and 9+-element ValueTuple`8 rest flattening
    // -------------------------------------------------------------------------

    @Fact
    func TryGetHandleBackedValueTupleElements_Flattens_8Element_And_9Element_ValueTuple8_RestChains() {
        using let override_ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.Default()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let vt1Def = RequireType(coreLib, "System.ValueTuple`1")
        let vt2Def = RequireType(coreLib, "System.ValueTuple`2")
        let vt8Def = RequireType(coreLib, "System.ValueTuple`8")
        let dateTime = RequireType(coreLib, "System.DateTime")

        // 8-element canonical ValueTuple<int..int, ValueTuple<DateTime>> -> 8 flat elements ending in DateTime.
        let rest1 = set.GetConstructed(vt1Def, ImmutableArray.Create[TypeSymbol](dateTime))
        let tuple8 = set.GetConstructed(
            vt8Def,
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                rest1
            )
        )
        Assert.True(EmitMetadataHelpers.TryGetHandleBackedValueTupleElements(tuple8, out var elems8))
        Assert.Equal(8, elems8.Length)
        Assert.Equal(dateTime, elems8[7])

        // 9-element canonical ValueTuple<int..int, ValueTuple<DateTime, string>> -> 9 flat elements.
        let rest2 = set.GetConstructed(vt2Def, ImmutableArray.Create[TypeSymbol](dateTime, TypeSymbol.String))
        let tuple9 = set.GetConstructed(
            vt8Def,
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                rest2
            )
        )
        Assert.True(EmitMetadataHelpers.TryGetHandleBackedValueTupleElements(tuple9, out var elems9))
        Assert.Equal(9, elems9.Length)
        Assert.Equal(dateTime, elems9[7])
        Assert.Equal(TypeSymbol.String, elems9[8])

        // Non-canonical ValueTuple`8 whose TRest is not a ValueTuple must be rejected.
        let nonCanonical8 = set.GetConstructed(
            vt8Def,
            ImmutableArray.Create[TypeSymbol](
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                TypeSymbol.Int32,
                dateTime
            )
        )
        Assert.False(EmitMetadataHelpers.TryGetHandleBackedValueTupleElements(nonCanonical8, out _))

        // End-to-end 8-element and 9-element imported ValueTuple unification in both mlc and handles.
        using let tupleFixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace LongTuple5144 {\n" +
                "    public static class TupleProvider {\n" +
                "        public static (int, int, int, int, int, int, int, DateTime) Make8() => (1, 2, 3, 4, 5, 6, 7, DateTime.MinValue);\n" +
                "        public static (int, int, int, int, int, int, int, DateTime, string) Make9() => (1, 2, 3, 4, 5, 6, 7, DateTime.MinValue, \"ok\");\n" +
                "    }\n" +
                "}\n",
            assemblyName: "LongTuple5144Lib"
        )
        let source = `package P5144LongTuple
import System
import LongTuple5144

public class LongTupleHost {
    public func Take8[T](value (int32, int32, int32, int32, int32, int32, int32, T)) T {
        return value.Item8
    }

    public func Take9[T](value (int32, int32, int32, int32, int32, int32, int32, DateTime, T)) T {
        return value.Item9
    }

    public func Run() (DateTime, string) {
        let a = this.Take8(TupleProvider.Make8())
        let b = this.Take9(TupleProvider.Make9())
        return (a, b)
    }
}
`
        let witnessSource = source.Replace("return (a, b)", "let _ = a\n        return (DateTime.MaxValue, b)")
        let _ = AssertMlcHandlesByteParity(tupleFixture.AssemblyPath, source, witnessSource, "Issue5144LongTupleParity")
    }

    // -------------------------------------------------------------------------
    // 7. PR #6539 review regression: declarationless imported ref struct StructSymbol aggregate
    // -------------------------------------------------------------------------

    @Fact
    func IsByRefLike_Detects_Declarationless_Imported_PrimaryCtor_RefStruct_And_Skips_CachedDelegateField() {
        // Direct regression check: a declarationless StructSymbol backed by a ref struct ClrType
        // has IsRefStruct == false (no syntax Declaration), yet EmitMetadataHelpers.IsByRefLike MUST return true.
        let importedRefStructAggregate = StructSymbol(
            name: "ReadOnlySpan",
            fields: ImmutableArray[FieldSymbol].Empty,
            accessibility: Accessibility.Public,
            declaration: nil,
            packageName: "System",
            isData: false,
            isInline: false,
            isClass: false,
            primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
            isOpen: false,
            baseClass: nil,
            clrType: typeof(ReadOnlySpan[char])
        )
        Assert.False(importedRefStructAggregate.IsRefStruct)
        Assert.True(EmitMetadataHelpers.IsByRefLike(importedRefStructAggregate))

        // End-to-end check: imported primary-constructor ref struct in a non-capturing lambda
        // must not synthesize a cached System.Func<SpanBox, int> field in either mlc or handles mode.
        using let refStructFixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace RefStruct5144 {\n" +
                "    public ref struct SpanBox(int value) {\n" +
                "        public int Code => value;\n" +
                "    }\n" +
                "    public delegate int SpanBoxFn(SpanBox b);\n" +
                "    public static class Runner {\n" +
                "        public static int Apply(SpanBoxFn fn, SpanBox b) => fn(b);\n" +
                "    }\n" +
                "}\n",
            assemblyName: "RefStruct5144Lib"
        )
        let source = `package P5144RefStruct
import System
import RefStruct5144

public class RefStructHost {
    public func Invoke(x int32) int32 {
        let box = SpanBox(x)
        return Runner.Apply((b SpanBox) -> b.Code + 1, box)
    }
}
`
        let witnessSource = source.Replace("b.Code + 1", "b.Code + 2")
        let (_, handlesBytes) = AssertMlcHandlesByteParity(
            refStructFixture.AssemblyPath,
            source,
            witnessSource,
            "Issue5144RefStructParity"
        )
        using let pe = PEReader(ImmutableArray.Create(handlesBytes))
        let reader = pe.GetMetadataReader()
        for tdHandle in reader.TypeDefinitions {
            let td = reader.GetTypeDefinition(tdHandle)
            let typeName = reader.GetString(td.Name)
            if typeName.Contains("<>c") {
                for fieldHandle in td.GetFields() {
                    let field = reader.GetFieldDefinition(fieldHandle)
                    var sig = reader.GetBlobReader(field.Signature)
                    let _ = sig.ReadSignatureHeader()
                    if sig.RemainingBytes > 0 && sig.ReadSignatureTypeCode() == SignatureTypeCode.GenericTypeInstance {
                        let _ = sig.ReadSignatureTypeCode()
                        let openHandle = sig.ReadTypeHandle()
                        if openHandle.Kind == HandleKind.TypeReference {
                            let openName = reader.GetString(
                                reader.GetTypeReference(TypeReferenceHandle(openHandle)).Name
                            )
                            Assert.False(
                                openName.StartsWith("Func`", StringComparison.Ordinal) || openName.StartsWith(
                                    "Action`",
                                    StringComparison.Ordinal
                                ),
                                "Ref struct SpanBox must never appear as a cached System.Func/Action field type."
                            )
                        }
                    }
                }
            }
        }
    }

    shared {
        private let DotClrTypePattern Regex = Regex("\\.ClrType\\b", RegexOptions.Compiled)
        private let PatternClrTypePattern Regex = Regex("\\bClrType\\s*:", RegexOptions.Compiled)

        private func RequireType(module MetadataModule, fullName string) MetadataTypeSymbol {
            let resolved = module.Set.TryResolveNameInAssembly(module.Identity.Name, fullName)
            Assert.NotNull(resolved)
            let sym = module.Set.GetTypeSymbol(resolved!!)
            Assert.NotNull(sym)
            return sym!!
        }

        private func AssertMlcHandlesByteParity(
            referencePath string,
            source string,
            witnessSource string,
            assemblyName string
        )(Mlc[]uint8, Handles[]uint8) {
            let mlcBytes = CompilePe(MetadataModelMode.Mlc, referencePath, source, assemblyName)
            let handlesBytes = CompilePe(MetadataModelMode.Handles, referencePath, source, assemblyName)
            let witnessBytes = CompilePe(MetadataModelMode.Handles, referencePath, witnessSource, assemblyName)

            let mlcHash = Convert.ToHexString(SHA256.HashData(mlcBytes))
            let handlesHash = Convert.ToHexString(SHA256.HashData(handlesBytes))
            let witnessHash = Convert.ToHexString(SHA256.HashData(witnessBytes))

            Assert.Equal(mlcHash, handlesHash)
            Assert.NotEqual(handlesHash, witnessHash)
            return (mlcBytes, handlesBytes)
        }

        private func CompilePe(
            mode MetadataModelMode,
            referencePath string,
            source string,
            assemblyName string
        )[]uint8 {
            using let override_ = MetadataModel.Override(mode)
            let refs = []string{referencePath, typeof(Gsharp.Concurrency.GoroutineRuntime).Assembly.Location}
            using let resolver = ReferenceResolver.WithReferences(refs)
            let tree = SyntaxTree.Parse(SourceText.From(source, "emit_parity.gs"))
            using let compilation = Compilation(resolver, ownsReferences: false, tree)
            using let stream = MemoryStream()
            let result = compilation.Emit(
                peStream: stream,
                pdbStream: nil,
                refStream: nil,
                assemblyName: assemblyName,
                assemblyVersion: "1.0.0.0"
            )
            if !result.Success {
                let diagText = string.Join(
                    Environment.NewLine,
                    result.Diagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
                )
                Assert.Fail("Emit failed in $mode mode:\n$diagText")
            }
            return stream.ToArray()
        }

        private func ScanFileForClrType(file string, offenders List[string]) {
            let relative = TestSource.RelativeStem(file)
            let lines = File.ReadAllLines(file)
            var inBlockComment = false
            for var i = 0; i < lines.Length; i++ {
                let code = StripCommentsAndStrings(lines[i], ref inBlockComment)
                if DotClrTypePattern.IsMatch(code) || PatternClrTypePattern.IsMatch(code) {
                    offenders.Add("$relative:${i + 1}: ${lines[i].Trim()}")
                }
            }
        }

        private func StripCommentsAndStrings(line string, ref inBlockComment bool) string {
            let sb = StringBuilder(line.Length)
            var i = 0
            while i < line.Length {
                if inBlockComment {
                    if i + 1 < line.Length && line[i] == '*' && line[i + 1] == '/' {
                        inBlockComment = false
                        i += 2
                    } else {
                        i++
                    }
                    continue
                }
                if i + 1 < line.Length && line[i] == '/' && line[i + 1] == '/' {
                    break
                }
                if i + 1 < line.Length && line[i] == '/' && line[i + 1] == '*' {
                    inBlockComment = true
                    i += 2
                    continue
                }
                if line[i] == '"' {
                    i++
                    while i < line.Length {
                        if line[i] == '\\' && i + 1 < line.Length {
                            i += 2
                            continue
                        }
                        if line[i] == '"' {
                            i++
                            break
                        }
                        i++
                    }
                    continue
                }
                if line[i] == '\'' {
                    i++
                    while i < line.Length {
                        if line[i] == '\\' && i + 1 < line.Length {
                            i += 2
                            continue
                        }
                        if line[i] == '\'' {
                            i++
                            break
                        }
                        i++
                    }
                    continue
                }
                sb.Append(line[i])
                i++
            }
            return sb.ToString()
        }
    }
}
