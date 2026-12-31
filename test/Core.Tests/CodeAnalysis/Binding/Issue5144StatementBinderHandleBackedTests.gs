// <copyright file="Issue5144StatementBinderHandleBackedTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.Tests
import GSharpBinder = GSharp.Core.CodeAnalysis.Binding.Binder
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Runtime.Loader
import System.Security.Cryptography
import System.Text
import System.Text.RegularExpressions
import Xunit

/// ADR-0209 PR 6e-iii (#5144): source-level `.ClrType` regression guard and handle-backed
/// (`ClrType == nil`) behavioral + `mlc`/`compare` PE parity tests covering all
/// `StatementBinder*.gs` partials and `StatementBinderHandleQueries.gs`.
open class Issue5144StatementBinderHandleBackedTests {
    // -------------------------------------------------------------------------
    // 1. Source-level regression guard: 0 `.ClrType` / `ClrType:` code reads
    // -------------------------------------------------------------------------

    @Fact
    func No_ClrType_References_In_All_StatementBinder_Files_And_Helper() {
        let offenders = List[string]()
        var scannedFiles = 0

        let bindingDir = Path.Combine(TestSource.Root, "src", "Core", "CodeAnalysis", "Binding")
        let files = Directory
            .GetFiles(bindingDir, "StatementBinder*.gs", SearchOption.TopDirectoryOnly)
            .OrderBy((p string) -> p, StringComparer.Ordinal)
            .ToArray()

        for file in files {
            Assert.True(File.Exists(file), "Expected source file not found: $file")
            scannedFiles++
            ScanFileForClrType(file, offenders)
        }

        Assert.Equal(10, scannedFiles)
        if offenders.Count > 0 {
            let sb = StringBuilder()
            sb.AppendLine(
                "ADR-0209 PR 6e-iii regression: found ${offenders.Count} `ClrType` code reference(s) in StatementBinder*:"
            )
            for offender in offenders {
                sb.AppendLine("  $offender")
            }
            Assert.Fail(sb.ToString())
        }
    }

    // -------------------------------------------------------------------------
    // 2. foreach over handle-backed List[SourceItem], IEnumerable[string?],
    //    Dictionary[string, SourceItem], arrays, custom patterns, and spoofs
    // -------------------------------------------------------------------------

    @Fact
    func ForRange_HandleBacked_List_IEnumerableNullable_Dictionary_Arrays_CustomPattern_And_Spoofs() {
        let patternImg = BuildPatternEnumerableImage("PatternEnum5144")
        let spoofImg = BuildSpoofedGenericInterfaceImage(
            "SpoofEnum5144",
            "System.Collections.Generic",
            "IEnumerable`1",
            "SpoofEnumerableImpl"
        )
        let set = BuildImageSetWithCustomImages(patternImg, spoofImg)
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let ctx = CompilationImportContext(set)

        let sourceItem = MakeSourceClass("SourceItem")
        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
        let dictDef = RequireType(coreLib, "System.Collections.Generic.Dictionary`2")

        // List[SourceItem] with CompilationImportContext
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](sourceItem),
                out var listOfSource,
                ctx
            )
        )
        Assert.Null(listOfSource.ClrType)
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedForRangeShape(
                listOfSource,
                out var listKind,
                out var listKey,
                out var listVal
            )
        )
        Assert.Equal(ForRangeKind.Enumerable, listKind)
        Assert.Equal(TypeSymbol.Int32, listKey)
        Assert.Same(sourceItem, listVal)

        // IEnumerable[string?] preserving #4321 element reference nullability
        let nullableString = NullableTypeSymbol.Get(TypeSymbol.String)
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                ienumDef,
                ImmutableArray.Create[TypeSymbol](nullableString),
                out var ienumNullableStr,
                ctx
            )
        )
        Assert.Null(ienumNullableStr.ClrType)
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedForRangeShape(
                ienumNullableStr,
                out var ienumKind,
                out _,
                out var ienumVal
            )
        )
        Assert.Equal(ForRangeKind.Enumerable, ienumKind)
        Assert.True(ienumVal.IsStatedNullable)
        Assert.True(ienumVal.TryGetStatedNullableUnderlying(out var ienumUnderlying))
        Assert.Equal(TypeSymbol.String, ienumUnderlying)

        // Dictionary[string, SourceItem] KeyValuePair deconstruction
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                dictDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String, sourceItem),
                out var dictOfSource,
                ctx
            )
        )
        Assert.Null(dictOfSource.ClrType)
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedForRangeShape(
                dictOfSource,
                out var dictKind,
                out var dictKey,
                out var dictVal
            )
        )
        Assert.Equal(ForRangeKind.Dictionary, dictKind)
        Assert.Equal(TypeSymbol.String, dictKey)
        Assert.Same(sourceItem, dictVal)

        // MetadataArrayTypeSymbol: vector T[] -> Indexed, non-vector T[*] -> PatternEnumerator
        let vecArr = set.GetArray(TypeSymbol.Int32)
        let nonVecArr = MetadataArrayTypeSymbol(TypeSymbol.Int32, isVector: false, ownerImageSet: set)
        Assert.Null(vecArr.ClrType)
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedForRangeShape(
                vecArr,
                out var vecKind,
                out _,
                out var vecVal
            )
        )
        Assert.Equal(ForRangeKind.Indexed, vecKind)
        Assert.Equal(TypeSymbol.Int32, vecVal)
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedForRangeShape(
                nonVecArr,
                out var nonVecKind,
                out _,
                out var nonVecVal
            )
        )
        Assert.Equal(ForRangeKind.PatternEnumerator, nonVecKind)
        Assert.Equal(TypeSymbol.Int32, nonVecVal)

        // Custom pattern-based enumerable with [Nullable(2)] Current -> string?
        let patternMod = set.FindModule("PatternEnum5144")!!
        let customSeq = RequireType(patternMod, "N5144.CustomSeq")
        Assert.Null(customSeq.ClrType)
        Assert.False(StatementBinderHandleQueries.IsGetEnumeratorAmbiguous(customSeq))
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedForRangeShape(
                customSeq,
                out var patKind,
                out _,
                out var patVal
            )
        )
        Assert.Equal(ForRangeKind.PatternEnumerator, patKind)
        Assert.True(patVal.IsStatedNullable)
        Assert.True(patVal.TryGetStatedNullableUnderlying(out var patUnderlying))
        Assert.Equal(TypeSymbol.String, patUnderlying)

        // Spoofed external System.Collections.Generic.IEnumerable<T> must be rejected
        let spoofMod = set.FindModule("SpoofEnum5144")!!
        let spoofImpl = RequireType(spoofMod, "N5144.SpoofEnumerableImpl")
        Assert.Null(spoofImpl.ClrType)
        Assert.False(StatementBinderHandleQueries.TryResolveHandleBackedForRangeShape(spoofImpl, out _, out _, out _))
    }

    // -------------------------------------------------------------------------
    // 3. await foreach over handle-backed IAsyncEnumerable[SourceItem],
    //    IAsyncEnumerable[string?], pattern async enumerable, and spoof rejection
    // -------------------------------------------------------------------------

    @Fact
    func AwaitFor_HandleBacked_IAsyncEnumerable_SourceItem_Nullable_Pattern_And_Spoofs() {
        let asyncPatternImg = BuildPatternAsyncEnumerableImage("PatternAsyncEnum5144")
        let spoofAsyncImg = BuildSpoofedGenericInterfaceImage(
            "SpoofAsyncEnum5144",
            "System.Collections.Generic",
            "IAsyncEnumerable`1",
            "SpoofAsyncImpl"
        )
        let set = BuildImageSetWithCustomImages(asyncPatternImg, spoofAsyncImg)
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let ctx = CompilationImportContext(set)

        let sourceItem = MakeSourceClass("AsyncSourceItem")
        let asyncEnumDef = RequireType(coreLib, "System.Collections.Generic.IAsyncEnumerable`1")

        // IAsyncEnumerable[SourceItem]
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                asyncEnumDef,
                ImmutableArray.Create[TypeSymbol](sourceItem),
                out var streamOfSource,
                ctx
            )
        )
        Assert.Null(streamOfSource.ClrType)
        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedAsyncEnumerableElementType(streamOfSource, out var asyncElem)
        )
        Assert.Same(sourceItem, asyncElem)

        // IAsyncEnumerable[string?] preserving #4321 nullability
        let nullableStr = NullableTypeSymbol.Get(TypeSymbol.String)
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                asyncEnumDef,
                ImmutableArray.Create[TypeSymbol](nullableStr),
                out var streamOfNullableStr,
                ctx
            )
        )
        Assert.Null(streamOfNullableStr.ClrType)
        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedAsyncEnumerableElementType(
                streamOfNullableStr,
                out var nullableAsyncElem
            )
        )
        Assert.True(nullableAsyncElem.IsStatedNullable)
        Assert.True(nullableAsyncElem.TryGetStatedNullableUnderlying(out var asyncUnderlying))
        Assert.Equal(TypeSymbol.String, asyncUnderlying)

        // Pattern-based async enumerable with [Nullable(2)] Current
        let asyncPatMod = set.FindModule("PatternAsyncEnum5144")!!
        let patStream = RequireType(asyncPatMod, "N5144.CustomAsyncSeq")
        Assert.Null(patStream.ClrType)
        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedAsyncEnumerableElementType(patStream, out var patAsyncElem)
        )
        Assert.True(patAsyncElem.IsStatedNullable)
        Assert.True(patAsyncElem.TryGetStatedNullableUnderlying(out var patAsyncUnderlying))
        Assert.Equal(TypeSymbol.String, patAsyncUnderlying)

        // Spoofed external System.Collections.Generic.IAsyncEnumerable<T> must be rejected
        let spoofMod = set.FindModule("SpoofAsyncEnum5144")!!
        let spoofAsync = RequireType(spoofMod, "N5144.SpoofAsyncImpl")
        Assert.Null(spoofAsync.ClrType)
        Assert.False(StatementBinderHandleQueries.TryGetHandleBackedAsyncEnumerableElementType(spoofAsync, out _))
    }

    // -------------------------------------------------------------------------
    // 4. using / await using over handle-backed IDisposable, IAsyncDisposable,
    //    ref struct pattern Dispose / DisposeAsync, Nullable<V>, and spoofs
    // -------------------------------------------------------------------------

    @Fact
    func Using_And_AwaitUsing_HandleBacked_Disposal_RefStructPattern_And_SpoofRejection() {
        let dispImg = BuildRefStructAndSpoofDisposableImage("DisposableTest5144")
        using let resolver = HandleResolver()
        let set = BuildImageSetWithCustomImages(dispImg)
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let dispMod = set.FindModule("DisposableTest5144")!!

        // Core-library MemoryStream implements both IDisposable and IAsyncDisposable
        let memStream = RequireType(coreLib, "System.IO.MemoryStream")
        Assert.Null(memStream.ClrType)
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                memStream,
                isAsync: false,
                resolver,
                out var syncShape
            )
        )
        Assert.False(syncShape.IsPatternBased)
        Assert.False(syncShape.IsAsync)

        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                memStream,
                isAsync: true,
                resolver,
                out var asyncShape
            )
        )
        Assert.False(asyncShape.IsPatternBased)
        Assert.True(asyncShape.IsAsync)

        // TryBuildHandleBackedDisposeCall / TryBuildHandleBackedDisposeAsyncCall produce bound calls with 0 diagnostics
        let diag = DiagnosticBag()
        let localVar = LocalVariableSymbol("ms", isReadOnly: true, memStream)
        Assert.True(
            StatementBinderHandleQueries.TryBuildHandleBackedDisposeCall(
                localVar,
                default(TextLocation),
                resolver,
                diag,
                out var syncCall
            )
        )
        Assert.NotNull(syncCall)
        Assert.Empty(diag)

        Assert.True(
            StatementBinderHandleQueries.TryBuildHandleBackedDisposeAsyncCall(
                localVar,
                default(TextLocation),
                nil,
                resolver,
                diag,
                out var asyncCall
            )
        )
        Assert.NotNull(asyncCall)
        Assert.IsType[BoundAwaitExpression](asyncCall)
        Assert.Empty(diag)

        // Nullable<V> wrapping a disposable value type (List<int>.Enumerator?)
        let listEnumDef = RequireType(coreLib, "System.Collections.Generic.List`1+Enumerator")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listEnumDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var listIntEnum
            )
        )
        let nullableListEnum = NullableTypeSymbol.Get(listIntEnum)
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                nullableListEnum,
                isAsync: false,
                resolver,
                out var nullableShape
            )
        )
        Assert.False(nullableShape.IsPatternBased)

        // ref struct with pattern Dispose() and ValueTask-returning DisposeAsync()
        let refDisposable = RequireType(dispMod, "N5144.RefPatternResource")
        Assert.Null(refDisposable.ClrType)
        Assert.True(refDisposable.IsByRefLike)
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                refDisposable,
                isAsync: false,
                resolver,
                out var refSyncShape
            )
        )
        Assert.True(refSyncShape.IsPatternBased)
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                refDisposable,
                isAsync: true,
                resolver,
                out var refAsyncShape
            )
        )
        Assert.True(refAsyncShape.IsPatternBased)
        Assert.True(refAsyncShape.IsAsync)

        // ref struct whose DisposeAsync() returns a spoofed non-core System.Threading.Tasks.ValueTask -> REJECTED
        let spoofValueTaskResource = RequireType(dispMod, "N5144.SpoofValueTaskResource")
        Assert.Null(spoofValueTaskResource.ClrType)
        Assert.False(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                spoofValueTaskResource,
                isAsync: true,
                resolver,
                out _
            )
        )

        // Spoofed external System.IDisposable interface AND class explicitly implementing it -> REJECTED
        let spoofIDisposable = RequireType(dispMod, "System.IDisposable")
        let spoofImpl = RequireType(dispMod, "N5144.ExplicitSpoofDisposable")
        Assert.Null(spoofIDisposable.ClrType)
        Assert.Null(spoofImpl.ClrType)
        Assert.False(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                spoofIDisposable,
                isAsync: false,
                resolver,
                out _
            )
        )
        Assert.False(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                spoofImpl,
                isAsync: false,
                resolver,
                out _
            )
        )
    }

    // -------------------------------------------------------------------------
    // 5. try/catch/throw over handle-backed System.Exception hierarchy,
    //    source subclass, cross-assembly MVID identity, and spoofed Exception
    // -------------------------------------------------------------------------

    @Fact
    func Throw_And_Catch_HandleBacked_ExceptionHierarchy_CrossAssemblyMvid_And_SpoofRejection() {
        let spoofExImg = BuildSimpleClassImage("SpoofException5144", "System", "Exception")
        let exAsmA = BuildExceptionSubclassImage("ExAsmA5144", "N5144", "CustomEx")
        let exAsmB = BuildExceptionSubclassImage("ExAsmB5144", "N5144", "CustomEx")
        using let resolver = HandleResolver()
        let set = BuildImageSetWithCustomImages(spoofExImg, exAsmA, exAsmB)
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let coreException = RequireType(coreLib, "System.Exception")
        let sysException = RequireType(coreLib, "System.SystemException")
        let invalidOpEx = RequireType(coreLib, "System.InvalidOperationException")
        let argEx = RequireType(coreLib, "System.ArgumentException")
        let stringBuilder = RequireType(coreLib, "System.Text.StringBuilder")
        let guidType = RequireType(coreLib, "System.Guid")

        Assert.Null(coreException.ClrType)
        Assert.Null(invalidOpEx.ClrType)

        // Core Exception subclasses are assignable to System.Exception and caught by base handlers
        Assert.True(StatementBinderHandleQueries.IsAssignableToExceptionType(invalidOpEx, coreException, resolver))
        Assert.True(StatementBinderHandleQueries.IsCaughtBy(invalidOpEx, coreException))
        Assert.True(StatementBinderHandleQueries.IsCaughtBy(invalidOpEx, sysException))
        Assert.False(StatementBinderHandleQueries.IsCaughtBy(invalidOpEx, argEx))

        // Source class inheriting handle-backed InvalidOperationException
        let sourceEx = MakeSourceClass("AppInvalidOpException", importedBase: invalidOpEx)
        Assert.True(StatementBinderHandleQueries.IsAssignableToExceptionType(sourceEx, coreException, resolver))
        Assert.True(StatementBinderHandleQueries.IsCaughtBy(sourceEx, coreException))
        Assert.True(StatementBinderHandleQueries.IsCaughtBy(sourceEx, invalidOpEx))
        Assert.False(StatementBinderHandleQueries.IsCaughtBy(sourceEx, argEx))

        // Non-exception class and value type are rejected
        Assert.False(StatementBinderHandleQueries.IsAssignableToExceptionType(stringBuilder, coreException, resolver))
        Assert.False(StatementBinderHandleQueries.IsAssignableToExceptionType(guidType, coreException, resolver))

        // Fake external System.Exception is rejected for throw and NOT caught by corelib System.Exception
        let spoofMod = set.FindModule("SpoofException5144")!!
        let spoofEx = RequireType(spoofMod, "System.Exception")
        Assert.Null(spoofEx.ClrType)
        Assert.False(StatementBinderHandleQueries.IsAssignableToExceptionType(spoofEx, coreException, resolver))
        Assert.False(StatementBinderHandleQueries.IsCaughtBy(spoofEx, coreException))

        // Same-named exceptions from different assemblies (different MVIDs) must NOT conflate
        let customExA = RequireType(set.FindModule("ExAsmA5144")!!, "N5144.CustomEx")
        let customExB = RequireType(set.FindModule("ExAsmB5144")!!, "N5144.CustomEx")
        Assert.Null(customExA.ClrType)
        Assert.Null(customExB.ClrType)
        Assert.True(StatementBinderHandleQueries.IsAssignableToExceptionType(customExA, coreException, resolver))
        Assert.True(StatementBinderHandleQueries.IsCaughtBy(customExA, customExA))
        Assert.False(StatementBinderHandleQueries.IsCaughtBy(customExA, customExB))
        Assert.False(StatementBinderHandleQueries.AreSameImportedRuntimeType(customExA, customExB))
    }

    /// A base class in an assembly that was not supplied may derive from `System.Exception`, so `throw` accepts the type.
    /// A chain that is known to its end without an exception type is refused, also when an interface of the type or a
    /// type argument of a base class is missing.
    @Fact
    func IsExceptionType_HandleBacked_AcceptsOnlyAnExceptionOrAnUnknownBase() {
        using let resolver = HandleResolver()
        let set = BuildImageSetWithCustomImages(
            BuildMissingReferencesImage("Missing5144User"),
            BuildSimpleClassImage("KnownBase5144", "N5144", "Plain")
        )
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let coreException = RequireType(coreLib, "System.Exception")
        let user = set.FindModule("Missing5144User")!!
        let orphan = RequireType(user, "N5144.Orphan")
        let plain = RequireType(set.FindModule("KnownBase5144")!!, "N5144.Plain")
        Assert.Null(orphan.ClrType)
        Assert.Null(plain.ClrType)
        Assert.False(StatementBinderHandleQueries.IsAssignableToExceptionType(orphan, coreException, resolver))
        Assert.True(StatementBinderHandleQueries.IsExceptionType(orphan, coreException, resolver))
        Assert.True(StatementBinderHandleQueries.IsExceptionType(coreException, coreException, resolver))
        Assert.False(StatementBinderHandleQueries.IsExceptionType(plain, coreException, resolver))
        for name in[]string{"N5144.WithMissingInterface", "N5144.WithMissingArgument"} {
            let known = RequireType(user, name)
            Assert.Null(known.ClrType)
            Assert.False(StatementBinderHandleQueries.IsExceptionType(known, coreException, resolver), name)
        }
    }

    // -------------------------------------------------------------------------
    // 6. lock, fixed, select await, yield iterator element, delegate, IsNullOrEmpty
    // -------------------------------------------------------------------------

    @Fact
    func Lock_Fixed_SelectAwait_Iterator_Delegate_And_IsNullOrEmpty_HandleBacked() {
        let spoofTaskImg = BuildSimpleClassImage("SpoofTask5144", "System.Threading.Tasks", "Task")
        let set = BuildImageSetWithCustomImages(spoofTaskImg)
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let ctx = CompilationImportContext(set)

        let lockType = RequireType(coreLib, "System.Threading.Lock")
        let objType = RequireType(coreLib, "System.Object")
        let dispIface = RequireType(coreLib, "System.IDisposable")
        let guidType = RequireType(coreLib, "System.Guid")
        let dateTimeKind = RequireType(coreLib, "System.DateTimeKind")
        let nullableGuid = NullableTypeSymbol.Get(guidType)
        let vecArr = set.GetArray(TypeSymbol.Int32)

        Assert.Null(lockType.ClrType)
        Assert.Null(guidType.ClrType)

        // lock: reference types & System.Threading.Lock accepted; handle-backed value types / enums / Nullable<V> rejected
        Assert.True(StatementBinderHandleQueries.IsLockableReferenceType(lockType))
        Assert.True(StatementBinderHandleQueries.IsLockableReferenceType(objType))
        Assert.True(StatementBinderHandleQueries.IsLockableReferenceType(dispIface))
        Assert.True(StatementBinderHandleQueries.IsLockableReferenceType(vecArr))
        Assert.False(StatementBinderHandleQueries.IsLockableReferenceType(guidType))
        Assert.False(StatementBinderHandleQueries.IsLockableReferenceType(dateTimeKind))
        Assert.False(StatementBinderHandleQueries.IsLockableReferenceType(nullableGuid))

        // select await: non-generic core Task vs Task<T> vs spoofed Task
        let taskDef = RequireType(coreLib, "System.Threading.Tasks.Task")
        let taskGenericDef = RequireType(coreLib, "System.Threading.Tasks.Task`1")
        let spoofTask = RequireType(set.FindModule("SpoofTask5144")!!, "System.Threading.Tasks.Task")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                taskGenericDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var taskOfInt
            )
        )
        Assert.True(StatementBinderHandleQueries.IsNonGenericTaskType(taskDef))
        Assert.False(StatementBinderHandleQueries.IsNonGenericTaskType(taskOfInt))
        Assert.False(StatementBinderHandleQueries.IsNonGenericTaskType(spoofTask))

        // yield return iterator element type
        let sourceItem = MakeSourceClass("YieldItem")
        let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
        let iasyncEnumDef = RequireType(coreLib, "System.Collections.Generic.IAsyncEnumerable`1")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                ienumDef,
                ImmutableArray.Create[TypeSymbol](sourceItem),
                out var ienumSource,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                iasyncEnumDef,
                ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(TypeSymbol.String)),
                out var iasyncNullableStr,
                ctx
            )
        )
        Assert.Same(sourceItem, StatementBinderHandleQueries.GetIteratorElementType(ienumSource))
        let asyncYieldElem = StatementBinderHandleQueries.GetIteratorElementType(iasyncNullableStr)
        Assert.True(asyncYieldElem.IsStatedNullable)

        // fixed: ReadOnlySpan<char> (ref readonly char with modreq(InAttribute)) & Span<SourceItem>
        let roSpanDef = RequireType(coreLib, "System.ReadOnlySpan`1")
        let spanDef = RequireType(coreLib, "System.Span`1")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                roSpanDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Char),
                out var roSpanChar
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                spanDef,
                ImmutableArray.Create[TypeSymbol](sourceItem),
                out var spanSource,
                ctx
            )
        )
        Assert.Null(roSpanChar.ClrType)
        Assert.True(StatementBinderHandleQueries.TryResolvePinnableElementType(roSpanChar, out var roSpanElem))
        Assert.Equal(TypeSymbol.Char, roSpanElem)
        Assert.True(StatementBinderHandleQueries.TryResolvePinnableElementType(spanSource, out var spanElem))
        Assert.Same(sourceItem, spanElem)

        Assert.True(
            StatementBinderHandleQueries.TryMatchFixedPointerPointee(
                PointerTypeSymbol.Get(TypeSymbol.UInt16),
                TypeSymbol.Char,
                FixedPinKind.String,
                out var strUInt16Matches
            )
        )
        Assert.True(strUInt16Matches)
        Assert.True(
            StatementBinderHandleQueries.TryMatchFixedPointerPointee(
                PointerTypeSymbol.Get(TypeSymbol.Int32),
                TypeSymbol.Char,
                FixedPinKind.PinnableReference,
                out var mismatchedPointee
            )
        )
        Assert.False(mismatchedPointee)

        // Delegate & IsNullOrEmpty
        let actionDef = RequireType(coreLib, "System.Action")
        let sbDef = RequireType(coreLib, "System.Text.StringBuilder")
        let strDef = RequireType(coreLib, "System.String")
        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var listInt
            )
        )
        Assert.True(StatementBinderHandleQueries.IsImportedDelegateType(actionDef))
        Assert.False(StatementBinderHandleQueries.IsImportedDelegateType(sbDef))
        Assert.True(StatementBinderHandleQueries.IsNullOrEmptyImportedReceiverType(strDef))
        Assert.True(StatementBinderHandleQueries.IsNullOrEmptyImportedReceiverType(listInt))
        Assert.False(StatementBinderHandleQueries.IsNullOrEmptyImportedReceiverType(guidType))
    }

    // -------------------------------------------------------------------------
    // 7. Narrowing & ADR-0213 region-analysis queries over handle-backed symbols
    // -------------------------------------------------------------------------

    @Fact
    func Narrowing_And_RegionAnalysis_Queries_Over_HandleBacked_Symbols() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let roSpanDef = RequireType(coreLib, "System.ReadOnlySpan`1")
        let byteDef = RequireType(coreLib, "System.Byte")
        let intDef = RequireType(coreLib, "System.Int32")
        let decDef = RequireType(coreLib, "System.Decimal")
        let guidDef = RequireType(coreLib, "System.Guid")
        let enumDef = RequireType(coreLib, "System.DateTimeKind")
        let indexDef = RequireType(coreLib, "System.Index")
        let rangeDef = RequireType(coreLib, "System.Range")
        let sbDef = RequireType(coreLib, "System.Text.StringBuilder")
        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let nullableDef = RequireType(coreLib, "System.Nullable`1")
        let dictDef = RequireType(coreLib, "System.Collections.Generic.Dictionary`2")

        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                roSpanDef,
                ImmutableArray.Create[TypeSymbol](byteDef),
                out var roByteSpan
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                roSpanDef,
                ImmutableArray.Create[TypeSymbol](intDef),
                out var roIntSpan
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                nullableDef,
                ImmutableArray.Create[TypeSymbol](guidDef),
                out var nullableGuidCtor
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                dictDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Int32),
                out var dictStrInt
            )
        )

        Assert.True(StatementBinderHandleQueries.IsReadOnlyByteSpanType(roByteSpan, resolver))
        Assert.False(StatementBinderHandleQueries.IsReadOnlyByteSpanType(roIntSpan, resolver))

        Assert.True(StatementBinderHandleQueries.IsValueTypeNullable(nullableGuidCtor))
        Assert.False(StatementBinderHandleQueries.IsValueTypeNullable(guidDef))
        Assert.False(StatementBinderHandleQueries.IsValueTypeNullable(NullableTypeSymbol.Get(TypeSymbol.String)))

        Assert.True(StatementBinderHandleQueries.IsPrimitiveEnumOrPointer(intDef))
        Assert.True(StatementBinderHandleQueries.IsPrimitiveEnumOrPointer(enumDef))
        Assert.False(StatementBinderHandleQueries.IsPrimitiveEnumOrPointer(decDef))
        Assert.True(StatementBinderHandleQueries.IsPrimitiveEnumOrDecimal(decDef))
        Assert.False(StatementBinderHandleQueries.IsPrimitiveEnumOrDecimal(guidDef))

        Assert.True(StatementBinderHandleQueries.IsImportedPlainClassOrScalar(intDef))
        Assert.True(StatementBinderHandleQueries.IsImportedPlainClassOrScalar(sbDef))
        Assert.False(StatementBinderHandleQueries.IsImportedPlainClassOrScalar(guidDef))
        Assert.False(StatementBinderHandleQueries.IsImportedPlainClassOrScalar(dictStrInt))

        Assert.True(StatementBinderHandleQueries.IsCoreIndexType(indexDef))
        Assert.False(StatementBinderHandleQueries.IsCoreIndexType(rangeDef))
        Assert.True(StatementBinderHandleQueries.IsCoreIndexOrRangeType(indexDef))
        Assert.True(StatementBinderHandleQueries.IsCoreIndexOrRangeType(rangeDef))
        Assert.False(StatementBinderHandleQueries.IsCoreIndexOrRangeType(sbDef))

        Assert.True(StatementBinderHandleQueries.ContainsOpenGenericParameters(listDef))
        Assert.False(StatementBinderHandleQueries.ContainsOpenGenericParameters(dictStrInt))

        Assert.True(StatementBinderHandleQueries.IsImportedSealedNonInterfaceType(sbDef, (t Type) -> t))
        Assert.False(StatementBinderHandleQueries.IsImportedInterfaceOrUnsealedClass(sbDef))
        Assert.True(
            StatementBinderHandleQueries.IsImportedInterfaceOrUnsealedClass(RequireType(coreLib, "System.IDisposable"))
        )

        Assert.True(StatementBinderHandleQueries.TryGetMetadataMemberType(nullableGuidCtor, "HasValue", out var hvType))
        Assert.Equal(TypeSymbol.Bool, hvType)
        Assert.True(StatementBinderHandleQueries.TryGetMetadataMemberType(nullableGuidCtor, "Value", out var valType))
        Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(guidDef, valType))
        Assert.True(StatementBinderHandleQueries.TryDeclaresMetadataMember(sbDef, "Length", out var hasLen))
        Assert.True(hasLen)
        Assert.True(StatementBinderHandleQueries.TryGetMetadataMemberShape(sbDef, "Append", out var appendShape))
        Assert.NotEqual(0, appendShape & 1)
        Assert.True(StatementBinderHandleQueries.LiteralKeepsItsValue("System.Int32", intDef))
        Assert.False(StatementBinderHandleQueries.LiteralKeepsItsValue("System.Int32", sbDef))
    }

    // -------------------------------------------------------------------------
    // 8. End-to-end mlc vs compare SHA-256 byte-identical PE & 0 disagreements
    // -------------------------------------------------------------------------

    @Fact
    func StatementBinder_Mlc_Vs_Compare_Produces_ByteIdentical_PE_And_Zero_Disagreements() {
        let source = `
            package StatementParity5144

            import System
            import System.Collections.Generic
            import System.IO
            import System.Threading
            import System.Threading.Tasks

            class Item {
                let label string
                init(label string) {
                    this.label = label
                }
            }

            class CustomAppException : InvalidOperationException {
                init(msg string) : base(msg) { }
            }

            func SumLoops(items List[Item], dict Dictionary[string, Item], labels IEnumerable[string?]) int32 {
                var total = 0
                for item in items {
                    total += item.label.Length
                }
                for k, v in dict {
                    total += k.Length + v.label.Length
                }
                for lbl in labels {
                    if !string.IsNullOrEmpty(lbl) {
                        total += lbl.Length
                    }
                }
                return total
            }

            func UseDisposableAndCatch(gate object, nativeLock Lock, maybeVal int32?) int32 {
                var result = 0
                lock gate {
                    result += 1
                }
                lock nativeLock {
                    result += 2
                }
                using let ms = MemoryStream() {
                    result += cast[int32](ms.Length)
                }
                try {
                    if maybeVal != nil {
                        result += maybeVal!!
                    }
                    if result < 0 {
                        throw CustomAppException("negative")
                    }
                } catch (e CustomAppException) {
                    result = -1
                } catch (e InvalidOperationException) {
                    result = -2
                } catch (e Exception) {
                    result = -3
                }
                return result
            }

            async func DrainAsync(stream IAsyncEnumerable[Item]) Task[int32] {
                var count = 0
                await using let ms = MemoryStream() {
                    await for item in stream {
                        count += item.label.Length
                    }
                    count += cast[int32](ms.Length)
                }
                return count
            }

            func YieldItems(items List[Item]) IEnumerable[Item] {
                for item in items {
                    yield item
                }
            }
            `
        let (mlcBytes, _) = EmitWithMetadataMode(source, MetadataModelMode.Mlc)
        let (compareBytes, disagreements) = EmitWithMetadataMode(source, MetadataModelMode.Compare)

        Assert.Equal(0, disagreements)
        Assert.Equal(SHA256.HashData(mlcBytes), SHA256.HashData(compareBytes))
    }

    // -------------------------------------------------------------------------
    // 9. Round-1 Copilot review regression tests (Findings 1–3)
    // -------------------------------------------------------------------------

    @Fact
    func Round1_Finding1_WithReferencesOnly_NullableDisposableStruct_UnwrapsSymbolically() {
        let externalStructImg = BuildExternalDisposableStructImage("ExternalDispStruct5144")
        using let resolver = HandleResolver()
        let set = BuildImageSetWithCustomImages(externalStructImg)
        let extMod = set.FindModule("ExternalDispStruct5144")!!

        // S is defined only in an unloaded reference image (never loaded in AppDomain).
        let dispStruct = RequireType(extMod, "N5144.ExternalDisposableStruct")
        Assert.Null(dispStruct.ClrType)
        Assert.True(dispStruct.Kinds.IsValueType)

        let nullableStruct = NullableTypeSymbol.Get(dispStruct)
        let localVar = LocalVariableSymbol("s", isReadOnly: true, nullableStruct)
        let diag = DiagnosticBag()

        // Sync using: receiver must be unwrapped symbolically to S (never left as Nullable<S>).
        Assert.True(
            StatementBinderHandleQueries.TryBuildHandleBackedDisposeCall(
                localVar,
                default(TextLocation),
                resolver,
                diag,
                out var syncCall
            )
        )
        Assert.Empty(diag)
        let syncInstanceCall = Assert.IsType[BoundImportedInstanceCallExpression](syncCall)
        let syncUnwrap = Assert.IsType[BoundUnaryExpression](syncInstanceCall.Receiver)
        Assert.Equal(BoundUnaryOperatorKind.NullAssertion, syncUnwrap.Op.Kind)
        Assert.Same(dispStruct, syncUnwrap.Type)
        Assert.False(syncUnwrap.Type.IsValueTypeNullable)

        // Async await using: receiver must also be unwrapped symbolically to S.
        Assert.True(
            StatementBinderHandleQueries.TryBuildHandleBackedDisposeAsyncCall(
                localVar,
                default(TextLocation),
                nil,
                resolver,
                diag,
                out var asyncCall
            )
        )
        Assert.Empty(diag)
        let awaitExpr = Assert.IsType[BoundAwaitExpression](asyncCall)
        let asyncInstanceCall = Assert.IsType[BoundImportedInstanceCallExpression](awaitExpr.Expression)
        let asyncUnwrap = Assert.IsType[BoundUnaryExpression](asyncInstanceCall.Receiver)
        Assert.Equal(BoundUnaryOperatorKind.NullAssertion, asyncUnwrap.Op.Kind)
        Assert.Same(dispStruct, asyncUnwrap.Type)
        Assert.False(asyncUnwrap.Type.IsValueTypeNullable)
    }

    @Fact
    func Round1_Finding2_SourceClass_Inheriting_HandleBacked_Base_Preserves_Source_Dispose_And_Interfaces() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let coreException = RequireType(coreLib, "System.Exception")
        let coreValueTask = RequireType(coreLib, "System.Threading.Tasks.ValueTask")
        let coreIDisposable = RequireType(coreLib, "System.IDisposable")
        let coreIAsyncDisposable = RequireType(coreLib, "System.IAsyncDisposable")
        Assert.Null(coreException.ClrType)
        Assert.Null(coreValueTask.ClrType)

        // Case A: source class `Resource : Exception` declaring public Dispose() and DisposeAsync() -> ValueTask.
        let resourceClass = MakeSourceClass("PatternResource", importedBase: coreException)
        let disposeMethod = FunctionSymbol(
            "Dispose",
            ImmutableArray[ParameterSymbol].Empty,
            TypeSymbol.Void,
            declaration: nil,
            $package: nil,
            accessibility: Accessibility.Public
        )
        let disposeAsyncMethod = FunctionSymbol(
            "DisposeAsync",
            ImmutableArray[ParameterSymbol].Empty,
            coreValueTask,
            declaration: nil,
            $package: nil,
            accessibility: Accessibility.Public
        )
        resourceClass.SetMethods(ImmutableArray.Create(disposeMethod, disposeAsyncMethod))

        let localPat = LocalVariableSymbol("r", isReadOnly: true, resourceClass)
        let diag = DiagnosticBag()

        Assert.True(
            StatementBinderHandleQueries.TryBuildHandleBackedDisposeCall(
                localPat,
                default(TextLocation),
                resolver,
                diag,
                out var syncCall
            )
        )
        Assert.Empty(diag)
        let userSyncCall = Assert.IsType[BoundUserInstanceCallExpression](syncCall)
        Assert.Same(disposeMethod, userSyncCall.Method)

        Assert.True(
            StatementBinderHandleQueries.TryBuildHandleBackedDisposeAsyncCall(
                localPat,
                default(TextLocation),
                nil,
                resolver,
                diag,
                out var asyncCall
            )
        )
        Assert.Empty(diag)
        let awaitExpr = Assert.IsType[BoundAwaitExpression](asyncCall)
        let userAsyncCall = Assert.IsType[BoundUserInstanceCallExpression](awaitExpr.Expression)
        Assert.Same(disposeAsyncMethod, userAsyncCall.Method)

        // Case B: source class `IfaceResource : Exception` implementing handle-backed IDisposable & IAsyncDisposable.
        let ifaceResource = MakeSourceClass("IfaceResource", importedBase: coreException)
        ifaceResource.SetImplementedClrInterfaces(
            ImmutableArray.Create[TypeSymbol](coreIDisposable, coreIAsyncDisposable)
        )
        let localIface = LocalVariableSymbol("ir", isReadOnly: true, ifaceResource)

        Assert.True(
            StatementBinderHandleQueries.TryBuildHandleBackedDisposeCall(
                localIface,
                default(TextLocation),
                resolver,
                diag,
                out var ifaceSyncCall
            )
        )
        Assert.Empty(diag)
        Assert.IsType[BoundImportedInstanceCallExpression](ifaceSyncCall)

        Assert.True(
            StatementBinderHandleQueries.TryBuildHandleBackedDisposeAsyncCall(
                localIface,
                default(TextLocation),
                nil,
                resolver,
                diag,
                out var ifaceAsyncCall
            )
        )
        Assert.Empty(diag)
        Assert.IsType[BoundAwaitExpression](ifaceAsyncCall)
    }

    @Fact
    func Round1_Finding3_Ordinary_Imported_Interfaces_Accepted_While_Spoofed_Framework_Namesakes_Rejected() {
        let ifaceImg = BuildOrdinaryAndSpoofedDisposableInterfacesImage("OrdinaryDispIfaces5144")
        using let resolver = HandleResolver()
        let set = BuildImageSetWithCustomImages(ifaceImg)
        let mod = set.FindModule("OrdinaryDispIfaces5144")!!

        let ordinaryIface = RequireType(mod, "N5144.IResource")
        let derivedIface = RequireType(mod, "N5144.IDerivedResource")
        let spoofIDisp = RequireType(mod, "System.IDisposable")
        let spoofIAsyncDisp = RequireType(mod, "System.IAsyncDisposable")
        let derivedFromSpoof = RequireType(mod, "N5144.IDerivedFromSpoof")

        Assert.Null(ordinaryIface.ClrType)
        Assert.Null(derivedIface.ClrType)

        // Ordinary imported interface declaring Dispose() and DisposeAsync() -> ACCEPTED (pattern-based).
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                ordinaryIface,
                isAsync: false,
                resolver,
                out var ordSync
            )
        )
        Assert.True(ordSync.IsPatternBased)
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                ordinaryIface,
                isAsync: true,
                resolver,
                out var ordAsync
            )
        )
        Assert.True(ordAsync.IsPatternBased)

        // Derived ordinary interface inheriting Dispose() and DisposeAsync() -> ACCEPTED.
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                derivedIface,
                isAsync: false,
                resolver,
                out var drvSync
            )
        )
        Assert.True(drvSync.IsPatternBased)
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                derivedIface,
                isAsync: true,
                resolver,
                out var drvAsync
            )
        )
        Assert.True(drvAsync.IsPatternBased)

        // Spoofed framework namesakes and interfaces inheriting only from them -> REJECTED.
        Assert.False(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                spoofIDisp,
                isAsync: false,
                resolver,
                out _
            )
        )
        Assert.False(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                spoofIAsyncDisp,
                isAsync: true,
                resolver,
                out _
            )
        )
        Assert.False(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                derivedFromSpoof,
                isAsync: false,
                resolver,
                out _
            )
        )
    }

    // -------------------------------------------------------------------------
    // 10. Round-2 Copilot review regression tests (Findings 1–4)
    // -------------------------------------------------------------------------

    @Fact
    func Round2_Finding1_Recursive_MetadataValueStruct_CycleGuard_And_TypeArgOverlap() {
        let recImg = BuildRecursiveValueStructImage("RecursiveValStruct5144")
        let set = BuildImageSetWithCustomImages(recImg)
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let recMod = set.FindModule("RecursiveValStruct5144")!!

        // struct Node { ImmutableArray<Node> Children; }
        let nodeType = RequireType(recMod, "N5144.Node")
        // struct DualHolder { ImmutableArray<int32> First; ImmutableArray<Target> Second; }
        let dualHolder = RequireType(recMod, "N5144.DualHolder")
        let targetType = RequireType(recMod, "N5144.Target")
        let guidType = RequireType(coreLib, "System.Guid")

        Assert.Null(nodeType.ClrType)
        Assert.Null(dualHolder.ClrType)

        using let resolver = HandleResolver()
        let binder = CreateStatementBinderForTests(resolver)

        // Must terminate without StackOverflowException on recursive struct Node -> ImmutableArray<Node> -> Node.
        Assert.False(binder.WrittenLocationMayHoldRoot(nodeType, guidType, isElement: false))
        // Must still detect type-argument overlap when the same generic struct (ImmutableArray<T>) appears twice
        // with different arguments (ImmutableArray<int32> then ImmutableArray<Target>).
        Assert.True(binder.WrittenLocationMayHoldRoot(dualHolder, targetType, isElement: false))
    }

    @Fact
    func Round2_Finding2_HandleBacked_KeyValuePair_Deconstruct_Preserves_Symbolic_SourceType_And_Nullability() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let ctx = CompilationImportContext(set)

        let sourceItem = MakeSourceClass("DeconstructItem")
        let kvpDef = RequireType(coreLib, "System.Collections.Generic.KeyValuePair`2")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                kvpDef,
                ImmutableArray.Create[TypeSymbol](sourceItem, TypeSymbol.Int32),
                out var kvpType,
                ctx
            )
        )
        Assert.Null(kvpType.ClrType)

        // Bind a real `let (k, v) = kvp` deconstruction through StatementBinder.TryBindImportedDeconstruct.
        let binder = CreateStatementBinderForTests(resolver)
        let kvpVar = LocalVariableSymbol("kvp", isReadOnly: true, kvpType)
        let receiver = BoundVariableExpression(nil, kvpVar)
        let tree = SyntaxTree.Parse(SourceText.From("func f() { let (k, v) = kvp }", "decon.gs"))
        let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()

        Assert.True(
            binder.TryBindImportedDeconstruct(
                receiver,
                deconStmt.Identifiers,
                deconStmt.Location,
                isReadOnly: true,
                out var boundStmts
            )
        )
        let decls = boundStmts.OfType[BoundVariableDeclaration]().ToArray()
        Assert.Equal(2, decls.Length)
        Assert.Equal("k", decls[0].Variable.Name)
        Assert.Same(sourceItem, decls[0].Variable.Type)
        Assert.Equal("v", decls[1].Variable.Name)
        Assert.Equal(TypeSymbol.Int32, decls[1].Variable.Type)

        // Also verify nullable element preservation: KeyValuePair[string?, SourceItem].
        let nullableStr = NullableTypeSymbol.Get(TypeSymbol.String)
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                kvpDef,
                ImmutableArray.Create[TypeSymbol](nullableStr, sourceItem),
                out var nullableKvp,
                ctx
            )
        )
        let kvpMethod = typeof(KeyValuePair[object, object]).GetMethod("Deconstruct")!!
        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedDeconstructOutParameterType(
                nullableKvp,
                kvpMethod,
                receiverOffset: 0,
                outIndex: 0,
                outArity: 2,
                out var outKeyType
            )
        )
        Assert.True(outKeyType.IsStatedNullable)
        Assert.True(outKeyType.TryGetStatedNullableUnderlying(out var outKeyUnderlying))
        Assert.Equal(TypeSymbol.String, outKeyUnderlying)
    }

    @Fact
    func Round2_Finding3_SourceClass_ExplicitlyImplementing_HandleBacked_Disposable_Without_ImportedBase() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let coreIDisp = RequireType(coreLib, "System.IDisposable")
        let coreIAsyncDisp = RequireType(coreLib, "System.IAsyncDisposable")
        Assert.Null(coreIDisp.ClrType)
        Assert.Null(coreIAsyncDisp.ClrType)

        // Case A: source class directly implementing handle-backed IDisposable & IAsyncDisposable (NO ImportedBaseType).
        let directSource = MakeSourceClass("ExplicitDispOnly")
        directSource.SetImplementedClrInterfaces(ImmutableArray.Create[TypeSymbol](coreIDisp, coreIAsyncDisp))
        Assert.True(StatementBinderHandleQueries.IsHandleBackedOrHasHandleBackedBase(directSource))

        let localDirect = LocalVariableSymbol("d", isReadOnly: true, directSource)
        let diag = DiagnosticBag()
        Assert.True(
            StatementBinderHandleQueries.TryBuildHandleBackedDisposeCall(
                localDirect,
                default(TextLocation),
                resolver,
                diag,
                out var syncCall
            )
        )
        Assert.Empty(diag)
        Assert.IsType[BoundImportedInstanceCallExpression](syncCall)

        Assert.True(
            StatementBinderHandleQueries.TryBuildHandleBackedDisposeAsyncCall(
                localDirect,
                default(TextLocation),
                nil,
                resolver,
                diag,
                out var asyncCall
            )
        )
        Assert.Empty(diag)
        Assert.IsType[BoundAwaitExpression](asyncCall)

        // Case B: source class implementing a source interface whose BaseClrInterfaces contains handle-backed IDisposable.
        let ifaceTree = SyntaxTree.Parse(SourceText.From("package Test5144\ninterface ILocalRes {}", "iface.gs"))
        let ifaceDecl = ifaceTree.Root.Members.OfType[InterfaceDeclarationSyntax]().First()
        let localIface = InterfaceSymbol("ILocalRes", Accessibility.Public, ifaceDecl, "Test5144")
        localIface.SetBaseClrInterfaces(ImmutableArray.Create[TypeSymbol](coreIDisp))
        let viaSourceIface = MakeSourceClass("ViaSourceIface")
        viaSourceIface.SetInterfaces(ImmutableArray.Create(localIface))
        Assert.True(StatementBinderHandleQueries.IsHandleBackedOrHasHandleBackedBase(viaSourceIface))

        let localVia = LocalVariableSymbol("v", isReadOnly: true, viaSourceIface)
        Assert.True(
            StatementBinderHandleQueries.TryBuildHandleBackedDisposeCall(
                localVia,
                default(TextLocation),
                resolver,
                diag,
                out var viaCall
            )
        )
        Assert.Empty(diag)
        Assert.IsType[BoundImportedInstanceCallExpression](viaCall)
    }

    @Fact
    func Round2_Finding4_Inherited_Ordinary_Interface_GetEnumerator_Accepted_While_Spoofed_IEnumerable_Rejected() {
        let inheritedImg = BuildInheritedPatternEnumerableInterfaceImage("InheritedEnumIface5144")
        let spoofImg = BuildSpoofedNonGenericIEnumerableImage("SpoofNonGenIEnum5144")
        let set = BuildImageSetWithCustomImages(inheritedImg, spoofImg)

        let inhMod = set.FindModule("InheritedEnumIface5144")!!
        let iChild = RequireType(inhMod, "N5144.IChild")
        Assert.Null(iChild.ClrType)
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedForRangeShape(
                iChild,
                out var childKind,
                out var childKey,
                out var childVal
            )
        )
        Assert.Equal(ForRangeKind.PatternEnumerator, childKind)
        Assert.Equal(TypeSymbol.Int32, childKey)
        Assert.True(childVal.TryGetPlatformUnderlying(out var childUnderlying))
        Assert.Equal(TypeSymbol.String, childUnderlying)

        // Spoofed external System.Collections.IEnumerable (non-corelib) must still be rejected.
        let spoofMod = set.FindModule("SpoofNonGenIEnum5144")!!
        let spoofDerived = RequireType(spoofMod, "N5144.ISpoofDerived")
        Assert.Null(spoofDerived.ClrType)
        Assert.False(
            StatementBinderHandleQueries.TryResolveHandleBackedForRangeShape(spoofDerived, out _, out _, out _)
        )
    }

    // -------------------------------------------------------------------------
    // 11. Round-3 Copilot review regression tests (Findings 1–5)
    // -------------------------------------------------------------------------

    @Fact
    func Round3_Finding1_Instance_Deconstruct_Skips_NonVoid_And_Generic_Overloads_And_Matches_Selected_Method() {
        let multiImg = BuildMultiDeconstructImage("MultiDecon5144")
        let set = BuildImageSetWithCustomImages(multiImg)
        let mod = set.FindModule("MultiDecon5144")!!
        let pairType = RequireType(mod, "N5144.MultiPair")
        Assert.Null(pairType.ClrType)

        // Load exact same PE bytes via reflection so the selected MethodInfo carries the exact MVID & MetadataToken.
        let loadedAsm = Assembly.Load(multiImg)
        let loadedType = loadedAsm.GetType("N5144.MultiPair", throwOnError: true)!!
        let voidDeconstruct = loadedType
            .GetMethods(BindingFlags.Public | BindingFlags.Instance)
            .Single(
                (m MethodInfo) -> m.Name == "Deconstruct" &&
                    !m.IsGenericMethod &&
                    m.ReturnType.FullName == "System.Void" &&
                    m.GetParameters().Length == 2
            )

        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedDeconstructOutParameterType(
                pairType,
                voidDeconstruct,
                receiverOffset: 0,
                outIndex: 0,
                outArity: 2,
                out var out0
            )
        )
        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedDeconstructOutParameterType(
                pairType,
                voidDeconstruct,
                receiverOffset: 0,
                outIndex: 1,
                outArity: 2,
                out var out1
            )
        )
        // Must match the void string overload (row 3), NOT the earlier `int Deconstruct(out int, out int)` (row 1).
        Assert.Equal(TypeSymbol.String, out0.StripTopLevelPlatform())
        Assert.Equal(TypeSymbol.String, out1.StripTopLevelPlatform())
    }

    @Fact
    func Round3_Finding2_Deep_66_Level_Exception_Hierarchy_Not_Truncated() {
        let deepImg = BuildDeepExceptionHierarchyImage("DeepExChain5144", depth: 66)
        using let resolver = HandleResolver()
        let set = BuildImageSetWithCustomImages(deepImg)
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let deepMod = set.FindModule("DeepExChain5144")!!

        let coreException = RequireType(coreLib, "System.Exception")
        let e0 = RequireType(deepMod, "N5144.E0")
        let e65 = RequireType(deepMod, "N5144.E65")
        Assert.Null(e0.ClrType)
        Assert.Null(e65.ClrType)

        // Depth 66 exceeds the removed 64-step cap: both catch coverage and throw assignability must succeed.
        Assert.True(StatementBinderHandleQueries.IsCaughtBy(e65, e0))
        Assert.True(StatementBinderHandleQueries.IsCaughtBy(e65, coreException))
        Assert.True(StatementBinderHandleQueries.IsAssignableToExceptionType(e65, coreException, resolver))
    }

    @Fact
    func Round3_Finding3_SourceInterface_And_ConstrainedTypeParameter_HandleBacked_Disposable_Cleanup() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let coreIDisp = RequireType(coreLib, "System.IDisposable")
        let coreIAsyncDisp = RequireType(coreLib, "System.IAsyncDisposable")
        Assert.Null(coreIDisp.ClrType)
        Assert.Null(coreIAsyncDisp.ClrType)

        // Source interface `IResource : IDisposable` and `IAsyncResource : IAsyncDisposable`.
        let ifaceTree = SyntaxTree.Parse(
            SourceText.From("package Test5144\ninterface IResource {}\ninterface IAsyncResource {}", "disp_iface.gs")
        )
        let ifaceDecls = ifaceTree.Root.Members.OfType[InterfaceDeclarationSyntax]().ToArray()
        let iResource = InterfaceSymbol("IResource", Accessibility.Public, ifaceDecls[0], "Test5144")
        iResource.SetBaseClrInterfaces(ImmutableArray.Create[TypeSymbol](coreIDisp))
        let iAsyncResource = InterfaceSymbol("IAsyncResource", Accessibility.Public, ifaceDecls[1], "Test5144")
        iAsyncResource.SetBaseClrInterfaces(ImmutableArray.Create[TypeSymbol](coreIAsyncDisp))

        Assert.True(StatementBinderHandleQueries.IsHandleBackedOrHasHandleBackedBase(iResource))
        Assert.True(StatementBinderHandleQueries.IsHandleBackedOrHasHandleBackedBase(iAsyncResource))

        let diag = DiagnosticBag()
        let ifaceVar = LocalVariableSymbol("r", isReadOnly: true, iResource)
        Assert.True(
            StatementBinderHandleQueries.TryBuildHandleBackedDisposeCall(
                ifaceVar,
                default(TextLocation),
                resolver,
                diag,
                out var ifaceSyncCall
            )
        )
        Assert.Empty(diag)
        Assert.IsType[BoundImportedInstanceCallExpression](ifaceSyncCall)

        let asyncIfaceVar = LocalVariableSymbol("ar", isReadOnly: true, iAsyncResource)
        Assert.True(
            StatementBinderHandleQueries.TryBuildHandleBackedDisposeAsyncCall(
                asyncIfaceVar,
                default(TextLocation),
                nil,
                resolver,
                diag,
                out var ifaceAsyncCall
            )
        )
        Assert.Empty(diag)
        Assert.IsType[BoundAwaitExpression](ifaceAsyncCall)

        // Type parameter `T` constrained to handle-backed `IDisposable` -> constrained. dispatch.
        let tpSync = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        tpSync.ClrInterfaceConstraint = coreIDisp
        Assert.True(StatementBinderHandleQueries.IsHandleBackedOrHasHandleBackedBase(tpSync))
        let tpSyncVar = LocalVariableSymbol("t", isReadOnly: true, tpSync)
        Assert.True(
            StatementBinderHandleQueries.TryBuildHandleBackedDisposeCall(
                tpSyncVar,
                default(TextLocation),
                resolver,
                diag,
                out var tpSyncCall
            )
        )
        Assert.Empty(diag)
        let constrainedSync = Assert.IsType[BoundImportedInstanceCallExpression](tpSyncCall)
        Assert.Same(tpSync, constrainedSync.ConstrainedReceiverTypeParameter)
        Assert.NotNull(constrainedSync.ConstrainedInterfaceType)

        // Type parameter `U` constrained to source `IAsyncResource : IAsyncDisposable` -> constrained. async dispatch.
        let tpAsync = TypeParameterSymbol(
            "U",
            1,
            TypeParameterConstraint.Any,
            TypeParameterVariance.None,
            interfaceConstraint: iAsyncResource
        )
        Assert.True(StatementBinderHandleQueries.IsHandleBackedOrHasHandleBackedBase(tpAsync))
        let tpAsyncVar = LocalVariableSymbol("u", isReadOnly: true, tpAsync)
        Assert.True(
            StatementBinderHandleQueries.TryBuildHandleBackedDisposeAsyncCall(
                tpAsyncVar,
                default(TextLocation),
                nil,
                resolver,
                diag,
                out var tpAsyncCall
            )
        )
        Assert.Empty(diag)
        let tpAwait = Assert.IsType[BoundAwaitExpression](tpAsyncCall)
        let constrainedAsync = Assert.IsType[BoundImportedInstanceCallExpression](tpAwait.Expression)
        Assert.Same(tpAsync, constrainedAsync.ConstrainedReceiverTypeParameter)
        Assert.NotNull(constrainedAsync.ConstrainedInterfaceType)

        // Dependent type parameter `V : T` -> constrained. sync dispatch.
        let tpDep = TypeParameterSymbol("V", 2, TypeParameterConstraint.Any, TypeParameterVariance.None)
        tpDep.TypeParameterBound = tpSync
        Assert.True(StatementBinderHandleQueries.IsHandleBackedOrHasHandleBackedBase(tpDep))
        let tpDepVar = LocalVariableSymbol("v", isReadOnly: true, tpDep)
        Assert.True(
            StatementBinderHandleQueries.TryBuildHandleBackedDisposeCall(
                tpDepVar,
                default(TextLocation),
                resolver,
                diag,
                out var tpDepCall
            )
        )
        Assert.Empty(diag)
        let constrainedDep = Assert.IsType[BoundImportedInstanceCallExpression](tpDepCall)
        Assert.Same(tpDep, constrainedDep.ConstrainedReceiverTypeParameter)
    }

    @Fact
    func Round3_Finding4_HandleBacked_MetadataArrayTypeSymbol_Accepted_By_IsNullOrEmpty() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!

        let vecArr = set.GetArray(TypeSymbol.Int32)
        let nonVecArr = MetadataArrayTypeSymbol(TypeSymbol.String, isVector: false, ownerImageSet: set)
        Assert.Null(vecArr.ClrType)
        Assert.Null(nonVecArr.ClrType)

        Assert.True(StatementBinderHandleQueries.IsNullOrEmptyImportedReceiverType(vecArr))
        Assert.True(StatementBinderHandleQueries.IsNullOrEmptyImportedReceiverType(nonVecArr))
        Assert.True(
            StatementBinderHandleQueries.IsNullOrEmptyImportedReceiverType(ArrayTypeSymbol.Get(TypeSymbol.Int32, 4))
        )
        Assert.True(
            StatementBinderHandleQueries.IsNullOrEmptyImportedReceiverType(SliceTypeSymbol.Get(TypeSymbol.String))
        )
        Assert.True(
            StatementBinderHandleQueries.IsNullOrEmptyImportedReceiverType(
                RectangularArrayTypeSymbol.Get(TypeSymbol.Int32, 2)
            )
        )
    }

    @Fact
    func Round3_Finding5_Extension_Deconstruct_Preserves_Declared_Out_Nullability() {
        let extImg = BuildExtensionDeconstructNullableOutImage("ExtDeconNull5144")
        let set = BuildImageSetWithCustomImages(extImg)
        let mod = set.FindModule("ExtDeconNull5144")!!
        let ctx = CompilationImportContext(set)

        let boxDef = RequireType(mod, "N5144.Box`1")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                boxDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out var boxOfString,
                ctx
            )
        )
        Assert.Null(boxOfString.ClrType)

        let loadedAsm = Assembly.Load(extImg)
        let extType = loadedAsm.GetType("N5144.BoxExtensions", throwOnError: true)!!
        let openDecon = extType.GetMethod("Deconstruct", BindingFlags.Public | BindingFlags.Static)!!
        let closedDecon = openDecon.MakeGenericMethod(typeof(object))

        // Extension signature: Deconstruct<T>(this Box<T> receiver, out T? value, out int count)
        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedDeconstructOutParameterType(
                boxOfString,
                closedDecon,
                receiverOffset: 1,
                outIndex: 0,
                outArity: 2,
                out var outValueType
            )
        )
        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedDeconstructOutParameterType(
                boxOfString,
                closedDecon,
                receiverOffset: 1,
                outIndex: 1,
                outArity: 2,
                out var outCountType
            )
        )
        // `out T? value` for Box<string> MUST preserve `[Nullable(2)]` -> `string?`, NOT `string`.
        Assert.True(outValueType.IsStatedNullable)
        Assert.True(outValueType.TryGetStatedNullableUnderlying(out var underlying))
        Assert.Equal(TypeSymbol.String, underlying)
        Assert.Equal(TypeSymbol.Int32, outCountType)
    }

    // -------------------------------------------------------------------------
    // 12. Round-4 Copilot review regression tests (Findings 1–5)
    // -------------------------------------------------------------------------

    @Fact
    func Round4_Finding1_Extension_Deconstruct_Emits_Symbolic_MethodSpec_With_SourceType_Not_Object() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconEmit5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            let extLibBytes = BuildEnumerableExtensionDeconstructImage("ExtDeconEmit5144")
            File.WriteAllBytes(extLibPath, extLibBytes)

            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let sourceItem = MakeSourceClass("DeconSourceItem")
            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](sourceItem),
                    out var ienumOfSource,
                    ctx
                )
            )
            Assert.Null(ienumOfSource.ClrType)

            // 1. Bind `let (first, count) = seq` via StatementBinder.TryBindImportedDeconstruct.
            let rootScope = BoundScope(nil, resolver)
            let _ = rootScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let gsharpBinder = GSharpBinder(rootScope, function: nil)
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!
            let stmtBinder = cast[StatementBinder](stmtField.GetValue(gsharpBinder)!!)

            let seqParam = ParameterSymbol("seq", ienumOfSource)
            let receiver = BoundVariableExpression(nil, seqParam)
            let tree = SyntaxTree.Parse(SourceText.From("func Use(seq object) { let (first, count) = seq }", "r4f1.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()

            Assert.True(
                stmtBinder.TryBindImportedDeconstruct(
                    receiver,
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var boundStmts
                )
            )

            // Verify bound call is BoundImportedCallExpression carrying symbolic [DeconSourceItem] type args.
            let callStmt = Assert.IsType[BoundExpressionStatement](boundStmts[0])
            let impCall = Assert.IsType[BoundImportedCallExpression](callStmt.Expression)
            Assert.Single(impCall.TypeArgumentSymbols)
            Assert.Same(sourceItem, impCall.TypeArgumentSymbols[0])

            let decls = boundStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, decls.Length)
            Assert.Same(sourceItem, decls[0].Variable.Type)
            Assert.Equal(TypeSymbol.Int32, decls[1].Variable.Type)

            // 2. Emit a real PE containing DeconSourceItem and a method executing the bound deconstruction,
            // and verify the PE MethodSpecification table instantiates Deconstruct<DeconSourceItem> (TypeDef, NOT Object).
            let pkg = PackageSymbol("ExtDeconConsumer5144", declaration: nil)
            let fnSym = FunctionSymbol(
                "RunDeconstruct",
                ImmutableArray.Create(seqParam),
                TypeSymbol.Void,
                declaration: nil,
                $package: pkg,
                accessibility: Accessibility.Public
            )
            let fnBody = BoundBlockStatement(nil, boundStmts.Add(BoundReturnStatement(nil, nil)))
            let emptyStmt = BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty)
            let program = BoundProgram(
                pkg,
                ImmutableArray.Create(pkg),
                ImmutableArray[Diagnostic].Empty,
                ImmutableDictionary.Create[FunctionSymbol, BoundBlockStatement]().Add(fnSym, fnBody),
                entryPoint: nil,
                statement: emptyStmt,
                structs: ImmutableArray.Create(sourceItem),
                interfaces: ImmutableArray[InterfaceSymbol].Empty
            )
            using let peStream = MemoryStream()
            ReflectionMetadataEmitter.Emit(program, peStream, resolver, "ExtDeconConsumer5144")

            let peBytes = peStream.ToArray()
            using let peReader = PEReader(ImmutableArray.Create(peBytes))
            let mdReader = peReader.GetMetadataReader()
            var sourceItemToken = 0
            for tdHandle in mdReader.TypeDefinitions {
                let td = mdReader.GetTypeDefinition(tdHandle)
                if mdReader.GetString(td.Name) == "DeconSourceItem" {
                    sourceItemToken = MetadataTokens.GetToken(tdHandle)
                    break
                }
            }
            Assert.NotEqual(0, sourceItemToken)

            var foundSymbolicMethodSpec = false
            let methodSpecCount = mdReader.GetTableRowCount(TableIndex.MethodSpec)
            for var msRow = 1; msRow <= methodSpecCount; msRow++ {
                let ms = mdReader.GetMethodSpecification(MetadataTokens.MethodSpecificationHandle(msRow))
                if ms.Method.Kind == HandleKind.MemberReference {
                    let mr = mdReader.GetMemberReference(cast[MemberReferenceHandle](ms.Method))
                    if mdReader.GetString(mr.Name) == "Deconstruct" {
                        let sigReader = mdReader.GetBlobReader(ms.Signature)
                        let callingConv = sigReader.ReadByte()
                        let genArity = sigReader.ReadCompressedInteger()
                        let elemType = sigReader.ReadByte()
                        Assert.Equal(0x0A, cast[int32](callingConv))
                        Assert.Equal(1, genArity)
                        // ELEMENT_TYPE_CLASS (0x12) + coded TypeDef token for DeconSourceItem (NOT ELEMENT_TYPE_OBJECT 0x1C).
                        Assert.Equal(0x12, cast[int32](elemType))
                        let codedToken = sigReader.ReadCompressedInteger()
                        let tag = codedToken & 0x3
                        let row = codedToken >> 2
                        Assert.Equal(0, tag)
                        Assert.Equal(MetadataTokens.GetRowNumber(MetadataTokens.EntityHandle(sourceItemToken)), row)
                        foundSymbolicMethodSpec = true
                    }
                }
            }
            Assert.True(foundSymbolicMethodSpec, "Expected MethodSpec row for Deconstruct<DeconSourceItem>")
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round4_Finding2_WrittenLocationMayHoldRoot_Handles_ConstructedMetadataTypeSymbol_With_TypeParameters() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let ctx = CompilationImportContext(set)

        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let tpT = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let tpU = TypeParameterSymbol("U", 1, TypeParameterConstraint.Any, TypeParameterVariance.None)

        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](tpT),
                out var listOfT,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](tpU),
                out var listOfU,
                ctx
            )
        )
        Assert.Null(listOfT.ClrType)
        Assert.Null(listOfU.ClrType)

        let binder = CreateStatementBinderForTests(resolver)
        // List[T] and List[U] can alias when callers instantiate T and U identically.
        Assert.True(binder.WrittenLocationMayHoldRoot(listOfT, listOfU, isElement: false))
    }

    @Fact
    func Round4_Finding3_FriendVisible_Internal_Instance_Deconstruct_Preserves_Symbolic_TypeArgs() {
        let internalImg = BuildInternalDeconstructImage("InternalDecon5144")
        let set = BuildImageSetWithCustomImages(internalImg)
        let mod = set.FindModule("InternalDecon5144")!!
        let ctx = CompilationImportContext(set)

        let sourceItem = MakeSourceClass("InternalDeconItem")
        let pairDef = RequireType(mod, "N5144.InternalPair`1")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                pairDef,
                ImmutableArray.Create[TypeSymbol](sourceItem),
                out var pairOfSource,
                ctx
            )
        )
        Assert.Null(pairOfSource.ClrType)

        let loadedAsm = Assembly.Load(internalImg)
        let openPairClr = loadedAsm.GetType("N5144.InternalPair`1", throwOnError: true)!!
        let closedPairClr = openPairClr.MakeGenericType(typeof(object))
        let internalDecon = closedPairClr.GetMethod("Deconstruct", BindingFlags.NonPublic | BindingFlags.Instance)!!
        Assert.True(internalDecon.IsAssembly)

        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedDeconstructOutParameterType(
                pairOfSource,
                internalDecon,
                receiverOffset: 0,
                outIndex: 0,
                outArity: 2,
                out var out0
            )
        )
        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedDeconstructOutParameterType(
                pairOfSource,
                internalDecon,
                receiverOffset: 0,
                outIndex: 1,
                outArity: 2,
                out var out1
            )
        )
        Assert.Same(sourceItem, out0)
        Assert.Equal(TypeSymbol.Int32, out1)
    }

    @Fact
    func Round4_Finding4_Inherited_Interface_Deconstruct_IChild_IParent_Preserves_Symbolic_TypeArgs() {
        let ifaceImg = BuildInheritedInterfaceDeconstructImage("InhIfaceDecon5144")
        let set = BuildImageSetWithCustomImages(ifaceImg)
        let mod = set.FindModule("InhIfaceDecon5144")!!
        let ctx = CompilationImportContext(set)

        let sourceItem = MakeSourceClass("IfaceDeconItem")
        let iChildDef = RequireType(mod, "N5144.IChild`1")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                iChildDef,
                ImmutableArray.Create[TypeSymbol](sourceItem),
                out var iChildOfSource,
                ctx
            )
        )
        Assert.Null(iChildOfSource.ClrType)

        let loadedAsm = Assembly.Load(ifaceImg)
        let openParentClr = loadedAsm.GetType("N5144.IParent`1", throwOnError: true)!!
        let closedParentClr = openParentClr.MakeGenericType(typeof(object))
        let parentDecon = closedParentClr.GetMethod("Deconstruct", BindingFlags.Public | BindingFlags.Instance)!!

        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedDeconstructOutParameterType(
                iChildOfSource,
                parentDecon,
                receiverOffset: 0,
                outIndex: 0,
                outArity: 2,
                out var out0
            )
        )
        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedDeconstructOutParameterType(
                iChildOfSource,
                parentDecon,
                receiverOffset: 0,
                outIndex: 1,
                outArity: 2,
                out var out1
            )
        )
        Assert.Same(sourceItem, out0)
        Assert.Equal(TypeSymbol.Int32, out1)
    }

    @Fact
    func Round4_Finding5_Nested_Extension_Deconstruct_Infers_Recursively_And_Rejects_Incomplete_Substitution() {
        let nestedImg = BuildNestedExtensionDeconstructImage("NestedExtDecon5144")
        let set = BuildImageSetWithCustomImages(nestedImg)
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let mod = set.FindModule("NestedExtDecon5144")!!
        let ctx = CompilationImportContext(set)

        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let pairDef = RequireType(mod, "N5144.Pair`2")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out var listOfString,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                pairDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, listOfString),
                out var pairOfIntAndListString,
                ctx
            )
        )
        Assert.Null(pairOfIntAndListString.ClrType)

        let loadedAsm = Assembly.Load(nestedImg)
        let extType = loadedAsm.GetType("N5144.PairExtensions", throwOnError: true)!!
        let nestedDecon = extType
            .GetMethod("Deconstruct", BindingFlags.Public | BindingFlags.Static)!!
            .MakeGenericMethod(typeof(int32), typeof(object))

        // Nested receiver `Pair<T, List<U>>` on `Pair<int32, List<string>>` must infer BOTH T=int32 AND U=string.
        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedDeconstructOutParameterType(
                pairOfIntAndListString,
                nestedDecon,
                receiverOffset: 1,
                outIndex: 0,
                outArity: 2,
                out var outT
            )
        )
        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedDeconstructOutParameterType(
                pairOfIntAndListString,
                nestedDecon,
                receiverOffset: 1,
                outIndex: 1,
                outArity: 2,
                out var outU
            )
        )
        Assert.Equal(TypeSymbol.Int32, outT)
        Assert.Equal(TypeSymbol.String, outU.StripTopLevelPlatform())

        // Incomplete substitution: `UnboundDeconstruct<T, U>(this Pair<T, int32>, out T, out U)` cannot bind U -> rejected!
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                pairDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.Int32),
                out var pairOfInts,
                ctx
            )
        )
        let incompleteDecon = extType
            .GetMethod("IncompleteDeconstruct", BindingFlags.Public | BindingFlags.Static)!!
            .MakeGenericMethod(typeof(int32), typeof(object))
        Assert.False(
            StatementBinderHandleQueries.TryInferHandleBackedExtensionDeconstructTypeArguments(
                pairOfInts,
                incompleteDecon,
                outArity: 2,
                out _,
                out _
            )
        )
        Assert.False(
            StatementBinderHandleQueries.TryGetHandleBackedDeconstructOutParameterType(
                pairOfInts,
                incompleteDecon,
                receiverOffset: 1,
                outIndex: 1,
                outArity: 2,
                out _
            )
        )
    }

    // -------------------------------------------------------------------------
    // 13. Round-5 Copilot review regression tests (Findings 1–3)
    // -------------------------------------------------------------------------

    @Fact
    func Round5_Finding1_WrittenLocationMayHoldRoot_Handles_MetadataArrayTypeSymbol_And_Vector_Distinction() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let binder = CreateStatementBinderForTests(resolver)

        let tpT = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let tpU = TypeParameterSymbol("U", 1, TypeParameterConstraint.Any, TypeParameterVariance.None)

        let vecT = MetadataArrayTypeSymbol(tpT, isVector: true, ownerImageSet: set, isCompilationOwned: true)
        let vecU = MetadataArrayTypeSymbol(tpU, isVector: true, ownerImageSet: set, isCompilationOwned: true)
        let nonVecT = MetadataArrayTypeSymbol(tpT, isVector: false, ownerImageSet: set, isCompilationOwned: true)
        let nonVecU = MetadataArrayTypeSymbol(tpU, isVector: false, ownerImageSet: set, isCompilationOwned: true)
        let arrT = ArrayTypeSymbol.Get(tpT, 4)
        let sliceT = SliceTypeSymbol.Get(tpT)
        let rect2T = RectangularArrayTypeSymbol.Get(tpT, 2)
        let rect2U = RectangularArrayTypeSymbol.Get(tpU, 2)
        let rect3U = RectangularArrayTypeSymbol.Get(tpU, 3)

        Assert.Null(vecT.ClrType)
        Assert.Null(nonVecT.ClrType)

        // Same vector / non-vector metadata array shapes with open type parameters can alias.
        Assert.True(binder.WrittenLocationMayHoldRoot(vecT, vecU, isElement: false))
        Assert.True(binder.WrittenLocationMayHoldRoot(nonVecT, nonVecU, isElement: false))
        // Cross-representation vector arrays (ArrayTypeSymbol / SliceTypeSymbol vs MetadataArrayTypeSymbol{IsVector: true}) alias.
        Assert.True(binder.WrittenLocationMayHoldRoot(arrT, vecU, isElement: false))
        Assert.True(binder.WrittenLocationMayHoldRoot(sliceT, vecU, isElement: false))
        Assert.True(binder.WrittenLocationMayHoldRoot(vecT, sliceT, isElement: false))
        // Vector vs non-vector distinction must be preserved.
        Assert.False(binder.WrittenLocationMayHoldRoot(vecT, nonVecU, isElement: false))
        Assert.False(binder.WrittenLocationMayHoldRoot(arrT, nonVecU, isElement: false))
        // Rectangular arrays overlap only at matching rank.
        Assert.True(binder.WrittenLocationMayHoldRoot(rect2T, rect2U, isElement: false))
        Assert.False(binder.WrittenLocationMayHoldRoot(rect2T, rect3U, isElement: false))
    }

    @Fact
    func Round5_Finding2_SourceClass_AsyncFunc_DisposeAsync_ValueTask_Uses_ObservableReturnType() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let coreException = RequireType(coreLib, "System.Exception")
        Assert.Null(coreException.ClrType)

        // `async func DisposeAsync() ValueTask` stores awaited result `Void` in FunctionSymbol.Type with
        // IsAsync == true and AsyncReturnsValueTask == true.
        let asyncResClass = MakeSourceClass("AsyncPatternResource", importedBase: coreException)
        let asyncDisposeMethod = FunctionSymbol(
            "DisposeAsync",
            ImmutableArray[ParameterSymbol].Empty,
            TypeSymbol.Void,
            declaration: nil,
            $package: nil,
            accessibility: Accessibility.Public
        )
        asyncDisposeMethod.IsAsync = true
        asyncDisposeMethod.AsyncReturnsValueTask = true
        asyncResClass.SetMethods(ImmutableArray.Create(asyncDisposeMethod))

        let localVar = LocalVariableSymbol("ar", isReadOnly: true, asyncResClass)
        let diag = DiagnosticBag()
        Assert.True(
            StatementBinderHandleQueries.TryBuildHandleBackedDisposeAsyncCall(
                localVar,
                default(TextLocation),
                nil,
                resolver,
                diag,
                out var asyncCall
            )
        )
        Assert.Empty(diag)
        let awaitExpr = Assert.IsType[BoundAwaitExpression](asyncCall)
        let userCall = Assert.IsType[BoundUserInstanceCallExpression](awaitExpr.Expression)
        Assert.Same(asyncDisposeMethod, userCall.Method)
        Assert.True(MetadataTypeSymbolQueries.HasFullName(userCall.Type, "System.Threading.Tasks.ValueTask"))

        // `async func DisposeAsync() Task` (AsyncReturnsValueTask == false) must still be rejected.
        let badAsyncClass = MakeSourceClass("AsyncTaskDisposeResource", importedBase: coreException)
        let badDisposeMethod = FunctionSymbol(
            "DisposeAsync",
            ImmutableArray[ParameterSymbol].Empty,
            TypeSymbol.Void,
            declaration: nil,
            $package: nil,
            accessibility: Accessibility.Public
        )
        badDisposeMethod.IsAsync = true
        badDisposeMethod.AsyncReturnsValueTask = false
        badAsyncClass.SetMethods(ImmutableArray.Create(badDisposeMethod))
        let badVar = LocalVariableSymbol("bad", isReadOnly: true, badAsyncClass)
        let badDiag = DiagnosticBag()
        Assert.True(
            StatementBinderHandleQueries.TryBuildHandleBackedDisposeAsyncCall(
                badVar,
                default(TextLocation),
                nil,
                resolver,
                badDiag,
                out var badCall
            )
        )
        Assert.Null(badCall)
        Assert.NotEmpty(badDiag)
    }

    @Fact
    func Round5_Finding3_Extension_Deconstruct_Preserves_Argument_Nullability_And_Reconciles_Repeated_Bindings() {
        let extImg = BuildEnumerableAndRepeatedExtensionDeconstructImage("ExtDeconNullPreserve5144")
        let set = BuildImageSetWithCustomImages(extImg)
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let ctx = CompilationImportContext(set)

        let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
        let dictDef = RequireType(coreLib, "System.Collections.Generic.Dictionary`2")
        let nullableStr = NullableTypeSymbol.Get(TypeSymbol.String)
        let platformStr = PlatformTypeSymbol.Get(TypeSymbol.String)
        let nullableInt = NullableTypeSymbol.Get(TypeSymbol.Int32)

        let loadedAsm = Assembly.Load(extImg)
        let extType = loadedAsm.GetType("N5144.NullPreserveExtensions", throwOnError: true)!!
        let seqDecon = extType
            .GetMethod("Deconstruct", BindingFlags.Public | BindingFlags.Static)!!
            .MakeGenericMethod(typeof(object))
        let repDecon = extType
            .GetMethod("DeconstructRepeated", BindingFlags.Public | BindingFlags.Static)!!
            .MakeGenericMethod(typeof(object))

        // 1. IEnumerable[string?] -> T inferred as `string?`, out T first is `string?` (NOT non-null `string`).
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                ienumDef,
                ImmutableArray.Create[TypeSymbol](nullableStr),
                out var ienumNullableStr,
                ctx
            )
        )
        Assert.Null(ienumNullableStr.ClrType)
        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedDeconstructOutParameterType(
                ienumNullableStr,
                seqDecon,
                receiverOffset: 1,
                outIndex: 0,
                outArity: 2,
                out var outFirstNullable
            )
        )
        Assert.True(outFirstNullable.IsStatedNullable)
        Assert.True(outFirstNullable.TryGetStatedNullableUnderlying(out var firstUnderlying))
        Assert.Equal(TypeSymbol.String, firstUnderlying)

        // 2. IEnumerable[string!] -> T inferred as `string!` (platform wrapper preserved).
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                ienumDef,
                ImmutableArray.Create[TypeSymbol](platformStr),
                out var ienumPlatformStr,
                ctx
            )
        )
        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedDeconstructOutParameterType(
                ienumPlatformStr,
                seqDecon,
                receiverOffset: 1,
                outIndex: 0,
                outArity: 2,
                out var outFirstPlatform
            )
        )
        Assert.True(outFirstPlatform.TryGetPlatformUnderlying(out var platUnderlying))
        Assert.Equal(TypeSymbol.String, platUnderlying)

        // 3. Repeated binding `Dictionary<T, T>` on `Dictionary[string, string?]` reconciles T -> `string?`.
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                dictDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String, nullableStr),
                out var dictStrNullableStr,
                ctx
            )
        )
        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedDeconstructOutParameterType(
                dictStrNullableStr,
                repDecon,
                receiverOffset: 1,
                outIndex: 0,
                outArity: 2,
                out var outRepKey
            )
        )
        Assert.True(outRepKey.IsStatedNullable)
        Assert.True(outRepKey.TryGetStatedNullableUnderlying(out var repUnderlying))
        Assert.Equal(TypeSymbol.String, repUnderlying)

        // 4. Repeated binding with incompatible types (`Dictionary[string, int32]` or `Dictionary[int32, int32?]`) fails.
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                dictDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Int32),
                out var dictMismatch,
                ctx
            )
        )
        Assert.False(
            StatementBinderHandleQueries.TryInferHandleBackedExtensionDeconstructTypeArguments(
                dictMismatch,
                repDecon,
                outArity: 2,
                out _,
                out _
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                dictDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, nullableInt),
                out var dictValueNullableMismatch,
                ctx
            )
        )
        Assert.False(
            StatementBinderHandleQueries.TryInferHandleBackedExtensionDeconstructTypeArguments(
                dictValueNullableMismatch,
                repDecon,
                outArity: 2,
                out _,
                out _
            )
        )
    }

    // -------------------------------------------------------------------------
    // 14. Round-6 Copilot review regression tests (Findings 1–5)
    // -------------------------------------------------------------------------

    @Fact
    func Round6_Finding1_Extension_Deconstruct_Validates_Generic_ClassConstraint_During_Selection() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconClassConstraint5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildClassConstrainedExtensionDeconstructImage("ExtDeconClassCstr5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            let sourceStruct = MakeSourceStruct("ValueItem")
            let sourceClass = MakeSourceClass("RefItem")

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](sourceStruct),
                    out var ienumOfStruct,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](sourceClass),
                    out var ienumOfClass,
                    ctx
                )
            )
            Assert.Null(ienumOfStruct.ClrType)
            Assert.Null(ienumOfClass.ClrType)

            let rootScope = BoundScope(nil, resolver)
            let _ = rootScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let gsharpBinder = GSharpBinder(rootScope, function: nil)
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!
            let stmtBinder = cast[StatementBinder](stmtField.GetValue(gsharpBinder)!!)
            let tree = SyntaxTree.Parse(SourceText.From("func Use(xs object) { let (first, count) = xs }", "r6f1.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()

            // IEnumerable[SourceStruct] MUST be rejected because `Deconstruct<T> where T : class` fails on struct.
            let structParam = ParameterSymbol("xs", ienumOfStruct)
            Assert.False(
                stmtBinder.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, structParam),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )

            // IEnumerable[SourceClass] satisfies `where T : class` and succeeds with symbolic [RefItem].
            let classParam = ParameterSymbol("xs", ienumOfClass)
            Assert.True(
                stmtBinder.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, classParam),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var boundStmts
                )
            )
            let callStmt = Assert.IsType[BoundExpressionStatement](boundStmts[0])
            let impCall = Assert.IsType[BoundImportedCallExpression](callStmt.Expression)
            Assert.Single(impCall.TypeArgumentSymbols)
            Assert.Same(sourceClass, impCall.TypeArgumentSymbols[0])
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round6_Finding2_Extension_Deconstruct_Validates_Nested_Receiver_Nullability_Contract() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconDictNull5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildNullableStrictDictExtensionDeconstructImage("ExtDeconDictNull5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let dictDef = RequireType(coreLib, "System.Collections.Generic.Dictionary`2")
            let nullableStr = NullableTypeSymbol.Get(TypeSymbol.String)
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    dictDef,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, nullableStr),
                    out var dictNullableVal,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    dictDef,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String),
                    out var dictNonNullVal,
                    ctx
                )
            )
            Assert.Null(dictNullableVal.ClrType)
            Assert.Null(dictNonNullVal.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(d object) { let (k, v) = d }", "r6f2.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()

            // Dictionary[int32, string?] vs `Dictionary<T, string>` (non-null) MUST NOT silently elide conversion!
            let badScope = BoundScope(nil, resolver)
            let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder = GSharpBinder(badScope, function: nil)
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!
            let badStmtBinder = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
            let badParam = ParameterSymbol("d", dictNullableVal)
            let _ = badStmtBinder.TryBindImportedDeconstruct(
                BoundVariableExpression(nil, badParam),
                deconStmt.Identifiers,
                deconStmt.Location,
                isReadOnly: true,
                out _
            )
            Assert.Contains(badBinder.Diagnostics, (d Diagnostic) -> d.Id == "GS0154" || d.Id == "GS0155")

            // Dictionary[int32, string] vs `Dictionary<T, string>` MUST succeed with 0 diagnostics.
            let goodScope = BoundScope(nil, resolver)
            let _ = goodScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let goodBinder = GSharpBinder(goodScope, function: nil)
            let goodStmtBinder = cast[StatementBinder](stmtField.GetValue(goodBinder)!!)
            let goodParam = ParameterSymbol("d", dictNonNullVal)
            Assert.True(
                goodStmtBinder.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, goodParam),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var goodStmts
                )
            )
            Assert.Empty(goodBinder.Diagnostics)
            let goodDecls = goodStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, goodDecls.Length)
            Assert.Equal(TypeSymbol.Int32, goodDecls[0].Variable.Type)
            Assert.Equal(TypeSymbol.String, goodDecls[1].Variable.Type)
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round6_Finding3_ConcreteClass_ExplicitlyImplementing_Ordinary_Interface_Dispose_And_DisposeAsync() {
        let libPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExplicitOrdinaryIfaceDisp5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            let img = BuildExplicitOrdinaryInterfaceDisposeImage("ExplicitOrdDisp5144")
            File.WriteAllBytes(libPath, img)
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{libPath})
            let set = resolver.ImageSet!!
            let mod = set.FindModule("ExplicitOrdDisp5144")!!

            let concreteImpl = RequireType(mod, "N5144.ExplicitResImpl")
            let spoofImpl = RequireType(mod, "N5144.ExplicitSpoofImpl")
            Assert.Null(concreteImpl.ClrType)
            Assert.Null(spoofImpl.ClrType)

            // Concrete class with ONLY explicit private IExplicitRes.Dispose()/DisposeAsync() -> ACCEPTED!
            Assert.True(
                StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                    concreteImpl,
                    isAsync: false,
                    resolver,
                    out var syncShape
                )
            )
            Assert.True(syncShape.IsPatternBased)
            Assert.True(
                StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                    concreteImpl,
                    isAsync: true,
                    resolver,
                    out var asyncShape
                )
            )
            Assert.True(asyncShape.IsPatternBased)

            // Both call builders succeed with 0 diagnostics and dispatch through the interface method.
            let diag = DiagnosticBag()
            let local = LocalVariableSymbol("c", isReadOnly: true, concreteImpl)
            Assert.True(
                StatementBinderHandleQueries.TryBuildHandleBackedDisposeCall(
                    local,
                    default(TextLocation),
                    resolver,
                    diag,
                    out var syncCall
                )
            )
            Assert.Empty(diag)
            let syncInstCall = Assert.IsType[BoundImportedInstanceCallExpression](syncCall)
            Assert.True(syncInstCall.Method.DeclaringType!!.IsInterface)

            Assert.True(
                StatementBinderHandleQueries.TryBuildHandleBackedDisposeAsyncCall(
                    local,
                    default(TextLocation),
                    nil,
                    resolver,
                    diag,
                    out var asyncCall
                )
            )
            Assert.Empty(diag)
            let awaitExpr = Assert.IsType[BoundAwaitExpression](asyncCall)
            let asyncInstCall = Assert.IsType[BoundImportedInstanceCallExpression](awaitExpr.Expression)
            Assert.True(asyncInstCall.Method.DeclaringType!!.IsInterface)

            // Spoofed external System.IDisposable explicit implementation -> STILL REJECTED!
            Assert.False(
                StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                    spoofImpl,
                    isAsync: false,
                    resolver,
                    out _
                )
            )
        } finally {
            if File.Exists(libPath) {
                File.Delete(libPath)
            }
        }
    }

    @Fact
    func Round6_Finding4_Derived_Invalid_Dispose_Or_DisposeAsync_Hides_Valid_Base_Method() {
        let img = BuildDerivedHidingInvalidDisposeImage("DerivedHideDisp5144")
        using let resolver = HandleResolver()
        let set = BuildImageSetWithCustomImages(img)
        let mod = set.FindModule("DerivedHideDisp5144")!!

        let validBase = RequireType(mod, "N5144.ValidBase")
        let goodDerived = RequireType(mod, "N5144.GoodDerived")
        let badDerived = RequireType(mod, "N5144.BadDerived")
        Assert.Null(validBase.ClrType)
        Assert.Null(badDerived.ClrType)

        // Base and non-hiding derived class succeed.
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                validBase,
                isAsync: false,
                resolver,
                out _
            )
        )
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                validBase,
                isAsync: true,
                resolver,
                out _
            )
        )
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                goodDerived,
                isAsync: false,
                resolver,
                out _
            )
        )
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                goodDerived,
                isAsync: true,
                resolver,
                out _
            )
        )

        // Derived declaring `new int Dispose()` and `new Task DisposeAsync()` MUST stop and reject (no fallthrough).
        Assert.False(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                badDerived,
                isAsync: false,
                resolver,
                out _
            )
        )
        Assert.False(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                badDerived,
                isAsync: true,
                resolver,
                out _
            )
        )
    }

    @Fact
    func Round6_Finding5_Repeated_Extension_Deconstruct_Rejects_Conflicting_Nested_Nullability_Without_Erased_Fallback() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconNestedRep5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildPairRepeatedExtensionDeconstructImage("ExtDeconNestedRep5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let mod = set.FindModule("ExtDeconNestedRep5144")!!
            let ctx = CompilationImportContext(set)

            let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
            let pairDef = RequireType(mod, "N5144.Pair`2")
            let nullableStr = NullableTypeSymbol.Get(TypeSymbol.String)

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                    out var listOfString,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](nullableStr),
                    out var listOfNullableString,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    pairDef,
                    ImmutableArray.Create[TypeSymbol](listOfString, listOfNullableString),
                    out var conflictingPair,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    pairDef,
                    ImmutableArray.Create[TypeSymbol](listOfString, listOfString),
                    out var matchingPair,
                    ctx
                )
            )
            Assert.Null(conflictingPair.ClrType)

            let rootScope = BoundScope(nil, resolver)
            let _ = rootScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let gsharpBinder = GSharpBinder(rootScope, function: nil)
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!
            let stmtBinder = cast[StatementBinder](stmtField.GetValue(gsharpBinder)!!)
            let tree = SyntaxTree.Parse(SourceText.From("func Use(p object) { let (val, count) = p }", "r6f5.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()

            // Conflicting nested contracts Pair[List[string], List[string?]] MUST be rejected without erased fallback.
            let badParam = ParameterSymbol("p", conflictingPair)
            Assert.False(
                stmtBinder.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, badParam),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )

            // Matching nested contracts Pair[List[string], List[string]] MUST succeed.
            let goodParam = ParameterSymbol("p", matchingPair)
            Assert.True(
                stmtBinder.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, goodParam),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var boundStmts
                )
            )
            let decls = boundStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, decls.Length)
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(listOfString, decls[0].Variable.Type))
            Assert.Equal(TypeSymbol.Int32, decls[1].Variable.Type)
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    // -------------------------------------------------------------------------
    // 15. Round-7 review regression tests (Findings 1–5)
    // -------------------------------------------------------------------------

    @Fact
    func Round7_Finding1_WrittenLocationMayHoldRoot_SiblingGenericStructFields_DoNotLeakVisitedSet() {
        using let resolver = HandleResolver()
        let binder = CreateStatementBinderForTests(resolver)
        let img = BuildSiblingGenericStructFieldsImage("SiblingGenericStruct5144")
        let set = BuildImageSetWithCustomImages(img)
        let customMod = set.FindModule("SiblingGenericStruct5144")!!
        let pairSym = RequireType(customMod, "N5144.Pair")
        Assert.Null(pairSym.ClrType)

        let stringArray = set.GetArray(TypeSymbol.String)
        let intArray = set.GetArray(TypeSymbol.Int32)
        let boolArray = set.GetArray(TypeSymbol.Bool)

        // Visiting Pair.A (Wrapper<int>) must NOT leak Wrapper<> into the visited set and skip Pair.B (Wrapper<string>).
        Assert.True(binder.WrittenLocationMayHoldRoot(pairSym, stringArray, isElement: false))
        Assert.True(
            binder.WrittenLocationMayHoldRoot(pairSym, SliceTypeSymbol.Get(TypeSymbol.String), isElement: false)
        )
        Assert.True(binder.WrittenLocationMayHoldRoot(pairSym, intArray, isElement: false))
        Assert.False(binder.WrittenLocationMayHoldRoot(pairSym, boolArray, isElement: false))
    }

    @Fact
    func Round7_Finding2_ExtensionDeconstruct_HandleBackedGuid_SatisfiesIComparableConstraint() {
        let okLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconIComp5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        let badLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconIDisp5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(
                okLibPath,
                BuildInterfaceConstrainedExtensionDeconstructImage("ExtDeconIComp5144", "System", "IComparable")
            )
            File.WriteAllBytes(
                badLibPath,
                BuildInterfaceConstrainedExtensionDeconstructImage("ExtDeconIDisp5144", "System", "IDisposable")
            )
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            let tree = SyntaxTree.Parse(SourceText.From("func Use(xs object) { let (first, count) = xs }", "r7f2.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive: handle-backed IEnumerable[Guid] MUST satisfy `where T : IComparable`.
            using let okResolver = ReferenceResolver.WithReferences([]string{okLibPath})
            let okSet = okResolver.ImageSet!!
            let okCore = okSet.FindModule("System.Private.CoreLib")!!
            let okCtx = CompilationImportContext(okSet)
            let ienumDef = RequireType(okCore, "System.Collections.Generic.IEnumerable`1")
            let guidDef = RequireType(okCore, "System.Guid")
            Assert.Null(guidDef.ClrType)
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    okSet,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](guidDef),
                    out var ienumOfGuid,
                    okCtx
                )
            )
            Assert.Null(ienumOfGuid.ClrType)
            let okScope = BoundScope(nil, okResolver)
            let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let okBinder = GSharpBinder(okScope, function: nil)
            let okStmtBinder = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
            let okParam = ParameterSymbol("xs", ienumOfGuid)
            Assert.True(
                okStmtBinder.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, okParam),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var boundStmts
                )
            )
            Assert.Empty(okBinder.Diagnostics)
            let decls = boundStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, decls.Length)
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(guidDef, decls[0].Variable.Type))
            Assert.Equal(TypeSymbol.Int32, decls[1].Variable.Type)

            // Negative: handle-backed IEnumerable[Guid] MUST still be rejected for `where T : IDisposable`.
            using let badResolver = ReferenceResolver.WithReferences([]string{badLibPath})
            let badSet = badResolver.ImageSet!!
            let badCore = badSet.FindModule("System.Private.CoreLib")!!
            let badCtx = CompilationImportContext(badSet)
            let badIenumDef = RequireType(badCore, "System.Collections.Generic.IEnumerable`1")
            let badGuidDef = RequireType(badCore, "System.Guid")
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    badSet,
                    badIenumDef,
                    ImmutableArray.Create[TypeSymbol](badGuidDef),
                    out var badIenumOfGuid,
                    badCtx
                )
            )
            let badScope = BoundScope(nil, badResolver)
            let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder = GSharpBinder(badScope, function: nil)
            let badStmtBinder = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
            let badParam = ParameterSymbol("xs", badIenumOfGuid)
            Assert.False(
                badStmtBinder.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, badParam),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
        } finally {
            if File.Exists(okLibPath) {
                File.Delete(okLibPath)
            }
            if File.Exists(badLibPath) {
                File.Delete(badLibPath)
            }
        }
    }

    @Fact
    func Round7_Finding3_FakeValueTaskInReferencedDll_NotValidatedAgainstItself() {
        let fakePath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "FakeValueTaskSelf5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(fakePath, BuildFakeValueTaskAndAsyncResourceImage("FakeValueTaskSelf5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{fakePath})
            let set = resolver.ImageSet!!
            let fakeMod = set.FindModule("FakeValueTaskSelf5144")!!
            let fakeVtDef = RequireType(fakeMod, "System.Threading.Tasks.ValueTask")
            let fakeResDef = RequireType(fakeMod, "N5144.FakeAsyncResource")
            Assert.Null(fakeVtDef.ClrType)
            Assert.Null(fakeResDef.ClrType)

            // Confirm the resolver actually selects the fake ValueTask by name (the exact self-validation hazard).
            Assert.True(
                resolver.TryResolveType(
                    "System.Threading.Tasks.ValueTask",
                    requireExternalVisibility: false,
                    out var resolvedVt
                )
            )
            Assert.Equal("FakeValueTaskSelf5144", resolvedVt.Assembly.GetName().Name)

            // Trusted provenance MUST reject the unsigned fake ValueTask and any DisposeAsync() returning it.
            Assert.False(StatementBinderHandleQueries.IsValueTaskDefinition(fakeVtDef, resolver))
            Assert.False(
                StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                    fakeResDef,
                    isAsync: true,
                    resolver,
                    out _
                )
            )
        } finally {
            if File.Exists(fakePath) {
                File.Delete(fakePath)
            }
        }
    }

    @Fact
    func Round7_Finding4_MicrosoftBclAsyncInterfaces_Backport_AcceptedForAwaitForDisposeAndIterator() {
        let signedImg = BuildAsyncInterfacesBackportImage("Microsoft.Bcl.AsyncInterfaces", signedWithContractsKey: true)
        let signedSet = BuildImageSetWithCustomImages(signedImg)
        let signedMod = signedSet.FindModule("Microsoft.Bcl.AsyncInterfaces")!!
        let signedCtx = CompilationImportContext(signedSet)
        let signedAsyncEnum = RequireType(signedMod, "System.Collections.Generic.IAsyncEnumerable`1")
        let signedAsyncEnumr = RequireType(signedMod, "System.Collections.Generic.IAsyncEnumerator`1")
        let signedRes = RequireType(signedMod, "N5144.BackportAsyncResource")
        Assert.Null(signedAsyncEnum.ClrType)
        Assert.Null(signedRes.ClrType)

        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                signedSet,
                signedAsyncEnum,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out var signedEnumOfStr,
                signedCtx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                signedSet,
                signedAsyncEnum,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var signedEnumOfInt,
                signedCtx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                signedSet,
                signedAsyncEnumr,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out var signedEnumrOfStr,
                signedCtx
            )
        )

        // Signed Microsoft.Bcl.AsyncInterfaces (PublicKeyToken=cc7b13ffcd2ddd51) MUST work across all 3 queries:
        // 1. `await for` stream element type
        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedAsyncEnumerableElementType(
                signedEnumOfStr,
                out var awaitForElem
            )
        )
        Assert.Equal(TypeSymbol.String, awaitForElem)
        // 2. `await using` interface disposal shape
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                signedRes,
                isAsync: true,
                references: nil,
                out var dispShape
            )
        )
        Assert.NotNull(dispShape)
        Assert.False(dispShape.IsPatternBased)
        // 3. Iterator `yield` element type
        Assert.Equal(TypeSymbol.Int32, StatementBinderHandleQueries.GetIteratorElementType(signedEnumOfInt))
        Assert.Equal(TypeSymbol.String, StatementBinderHandleQueries.GetIteratorElementType(signedEnumrOfStr))

        // Unsigned spoof with the same assembly name MUST be rejected across all 3 queries.
        let unsignedImg = BuildAsyncInterfacesBackportImage(
            "Microsoft.Bcl.AsyncInterfaces",
            signedWithContractsKey: false
        )
        let unsignedSet = BuildImageSetWithCustomImages(unsignedImg)
        let unsignedMod = unsignedSet.FindModule("Microsoft.Bcl.AsyncInterfaces")!!
        let unsignedCtx = CompilationImportContext(unsignedSet)
        let unsignedAsyncEnum = RequireType(unsignedMod, "System.Collections.Generic.IAsyncEnumerable`1")
        let unsignedRes = RequireType(unsignedMod, "N5144.BackportAsyncResource")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                unsignedSet,
                unsignedAsyncEnum,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out var unsignedEnumOfStr,
                unsignedCtx
            )
        )
        Assert.False(
            StatementBinderHandleQueries.TryGetHandleBackedAsyncEnumerableElementType(unsignedEnumOfStr, out _)
        )
        Assert.False(
            StatementBinderHandleQueries.TryResolveHandleBackedDisposableShape(
                unsignedRes,
                isAsync: true,
                references: nil,
                out _
            )
        )
        Assert.Equal(TypeSymbol.Object, StatementBinderHandleQueries.GetIteratorElementType(unsignedEnumOfStr))
    }

    @Fact
    func Round7_Finding5_ExtensionDeconstruct_CovariantPlatformArgument_RejectsIEnumerableOfPlatformString() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconPlatformCov5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildNullableStrictEnumerableStringDeconstructImage("ExtDeconPlatCov5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            let stringDef = RequireType(coreLib, "System.String")
            let platformStr = PlatformTypeSymbol.Get(stringDef)
            let nullableStr = NullableTypeSymbol.Get(stringDef)
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](platformStr),
                    out var ienumOfPlatformStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var ienumOfNonNullStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](nullableStr),
                    out var ienumOfNullableStr,
                    ctx
                )
            )
            Assert.Null(ienumOfPlatformStr.ClrType)

            // Canonical platform-argument rule MUST reject IEnumerable[string!] -> IEnumerable[string] even though
            // IEnumerable<out T> is covariant, while permitting ADR-0186 §3 rule 2 widening IEnumerable[string!] -> IEnumerable[string?].
            Assert.False(
                StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                    ienumOfPlatformStr,
                    ienumOfNonNullStr,
                    out _
                )
            )
            Assert.True(
                StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                    ienumOfPlatformStr,
                    ienumOfNullableStr,
                    out _
                )
            )

            // End-to-end TryBindImportedDeconstruct MUST NOT skip BindConversion for IEnumerable[string!] -> IEnumerable<string>.
            let tree = SyntaxTree.Parse(SourceText.From("func Use(xs object) { let (first, count) = xs }", "r7f5.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            let badScope = BoundScope(nil, resolver)
            let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder = GSharpBinder(badScope, function: nil)
            let badStmtBinder = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
            let badParam = ParameterSymbol("xs", ienumOfPlatformStr)
            let _ = badStmtBinder.TryBindImportedDeconstruct(
                BoundVariableExpression(nil, badParam),
                deconStmt.Identifiers,
                deconStmt.Location,
                isReadOnly: true,
                out _
            )
            Assert.Contains(badBinder.Diagnostics, (d Diagnostic) -> d.Id == "GS0154" || d.Id == "GS0155")

            // Non-null IEnumerable[string] MUST bind cleanly with 0 diagnostics.
            let goodScope = BoundScope(nil, resolver)
            let _ = goodScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let goodBinder = GSharpBinder(goodScope, function: nil)
            let goodStmtBinder = cast[StatementBinder](stmtField.GetValue(goodBinder)!!)
            let goodParam = ParameterSymbol("xs", ienumOfNonNullStr)
            Assert.True(
                goodStmtBinder.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, goodParam),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var goodStmts
                )
            )
            Assert.Empty(goodBinder.Diagnostics)
            let goodDecls = goodStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, goodDecls.Length)
            Assert.Equal(TypeSymbol.String, goodDecls[0].Variable.Type)
            Assert.Equal(TypeSymbol.Int32, goodDecls[1].Variable.Type)
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    // -------------------------------------------------------------------------
    // 16. Round-8 review regression tests (Findings 1–4)
    // -------------------------------------------------------------------------

    @Fact
    func Round8_Finding1_AreSameImportedRuntimeType_And_WrittenLocationMayHoldRoot_MatchSourceClassMetadataVectorAndFixedArray() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let binder = CreateStatementBinderForTests(resolver)

        let itemClass = MakeSourceClass("Item")
        let otherClass = MakeSourceClass("OtherItem")
        Assert.Null(itemClass.ClrType)

        let mdVecItem = MetadataArrayTypeSymbol(itemClass, isVector: true, ownerImageSet: set, isCompilationOwned: true)
        let mdNonVecItem = MetadataArrayTypeSymbol(
            itemClass,
            isVector: false,
            ownerImageSet: set,
            isCompilationOwned: true
        )
        let fixedArrItem = ArrayTypeSymbol.Get(itemClass, 3)
        let fixedArrOther = ArrayTypeSymbol.Get(otherClass, 3)
        Assert.Null(mdVecItem.ClrType)
        Assert.Null(fixedArrItem.ClrType)

        // Same CLR array shape over source class with nil ClrType MUST match in both directions.
        Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(mdVecItem, fixedArrItem))
        Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(fixedArrItem, mdVecItem))
        Assert.True(binder.WrittenLocationMayHoldRoot(mdVecItem, fixedArrItem, isElement: false))
        Assert.True(binder.WrittenLocationMayHoldRoot(fixedArrItem, mdVecItem, isElement: false))

        // Non-vector vs vector and distinct element types MUST remain distinct.
        Assert.False(StatementBinderHandleQueries.AreSameImportedRuntimeType(mdNonVecItem, fixedArrItem))
        Assert.False(StatementBinderHandleQueries.AreSameImportedRuntimeType(mdVecItem, fixedArrOther))
    }

    @Fact
    func Round8_Finding2_ExtensionDeconstruct_HandleBackedSourceItemArray_AcceptsIEnumerableReceiver() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconArrRecv5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildGenericEnumerableExtensionDeconstructImage("ExtDeconArrRecv5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            let stringDef = RequireType(coreLib, "System.String")
            let sourceItem = MakeSourceClass("SourceItem")
            let mdSourceArray = MetadataArrayTypeSymbol(
                sourceItem,
                isVector: true,
                ownerImageSet: set,
                isCompilationOwned: true
            )
            let mdNullableStrArray = MetadataArrayTypeSymbol(
                NullableTypeSymbol.Get(stringDef),
                isVector: true,
                ownerImageSet: set,
                isCompilationOwned: false
            )
            Assert.Null(mdSourceArray.ClrType)

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](sourceItem),
                    out var ienumOfSource,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var ienumOfNonNullStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringDef)),
                    out var ienumOfNullableStr,
                    ctx
                )
            )

            // Vector MetadataArrayTypeSymbol MUST be accepted for IEnumerable<T> while preserving element nullability.
            Assert.True(
                StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                    mdSourceArray,
                    ienumOfSource,
                    out _
                )
            )
            Assert.False(
                StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                    mdNullableStrArray,
                    ienumOfNonNullStr,
                    out _
                )
            )
            Assert.True(
                StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                    mdNullableStrArray,
                    ienumOfNullableStr,
                    out _
                )
            )

            // End-to-end TryBindImportedDeconstruct on SourceItem[] MUST succeed with 0 diagnostics.
            let rootScope = BoundScope(nil, resolver)
            let _ = rootScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let gsharpBinder = GSharpBinder(rootScope, function: nil)
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!
            let stmtBinder = cast[StatementBinder](stmtField.GetValue(gsharpBinder)!!)
            let tree = SyntaxTree.Parse(SourceText.From("func Use(xs object) { let (first, count) = xs }", "r8f2.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let arrParam = ParameterSymbol("xs", mdSourceArray)
            Assert.True(
                stmtBinder.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, arrParam),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var boundStmts
                )
            )
            Assert.Empty(gsharpBinder.Diagnostics)
            let decls = boundStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, decls.Length)
            Assert.Same(sourceItem, decls[0].Variable.Type)
            Assert.Equal(TypeSymbol.Int32, decls[1].Variable.Type)
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round8_Finding3_ExtensionDeconstruct_GenericConstraint_ValidatesNestedNullabilityOnIListString() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconIListStr5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(
                extLibPath,
                BuildNullableIListStringConstrainedExtensionDeconstructImage("ExtIListStr5144")
            )
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
            let stringDef = RequireType(coreLib, "System.String")

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringDef)),
                    out var listOfNullableStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var listOfNonNullStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](listOfNullableStr),
                    out var ienumOfListNullableStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](listOfNonNullStr),
                    out var ienumOfListNonNullStr,
                    ctx
                )
            )
            Assert.Null(ienumOfListNullableStr.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(xs object) { let (first, count) = xs }", "r8f3.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // IEnumerable[List[string?]] MUST be rejected for `where T : IList<string>` (non-null).
            let badScope = BoundScope(nil, resolver)
            let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder = GSharpBinder(badScope, function: nil)
            let badStmtBinder = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
            let badParam = ParameterSymbol("xs", ienumOfListNullableStr)
            Assert.False(
                badStmtBinder.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, badParam),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )

            // IEnumerable[List[string]] MUST satisfy `where T : IList<string>` and bind cleanly.
            let goodScope = BoundScope(nil, resolver)
            let _ = goodScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let goodBinder = GSharpBinder(goodScope, function: nil)
            let goodStmtBinder = cast[StatementBinder](stmtField.GetValue(goodBinder)!!)
            let goodParam = ParameterSymbol("xs", ienumOfListNonNullStr)
            Assert.True(
                goodStmtBinder.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, goodParam),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var goodStmts
                )
            )
            Assert.Empty(goodBinder.Diagnostics)
            let goodDecls = goodStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, goodDecls.Length)
            Assert.Equal(TypeSymbol.String, goodDecls[0].Variable.Type)
            Assert.Equal(TypeSymbol.Int32, goodDecls[1].Variable.Type)
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round8_Finding4_AnnotationAwareSupertypeProjection_PreservesNullableAcrossRowsAndInheritedInterfaceDeconstruct() {
        let libPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "AnnotatedHierDecon5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            let img = BuildAnnotatedRowsAndChildInterfaceDeconstructImage("AnnotatedHierDecon5144")
            File.WriteAllBytes(libPath, img)
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{libPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let customMod = set.FindModule("AnnotatedHierDecon5144")!!
            let ctx = CompilationImportContext(set)

            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            let stringDef = RequireType(coreLib, "System.String")
            let rowsDef = RequireType(customMod, "N5144.Rows`1")
            let iChildDef = RequireType(customMod, "N5144.IChild`1")

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    rowsDef,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                    out var rowsOfInt,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    iChildDef,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                    out var iChildOfInt,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var ienumOfNonNullStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringDef)),
                    out var ienumOfNullableStr,
                    ctx
                )
            )
            Assert.Null(rowsOfInt.ClrType)
            Assert.Null(iChildOfInt.ClrType)

            // Part A: `Rows<T> : List<string?>` MUST infer `U = string?` for `Deconstruct<U>(this IEnumerable<U>, ...)`
            // and MUST reject non-null `IEnumerable[string]` while accepting `IEnumerable[string?]`.
            let loadedAsm = Assembly.Load(img)
            let extType = loadedAsm.GetType("N5144.RowsDeconExt", throwOnError: true)!!
            let extDecon = extType.GetMethod("Deconstruct", BindingFlags.Public | BindingFlags.Static)!!
            Assert.True(
                StatementBinderHandleQueries.TryInferHandleBackedExtensionDeconstructTypeArguments(
                    rowsOfInt,
                    extDecon,
                    outArity: 2,
                    out _,
                    out var inferredArgs
                )
            )
            Assert.Single(inferredArgs)
            Assert.Equal(ReferenceNullabilityKind.Nullable, inferredArgs[0].ReferenceNullability)
            Assert.False(
                StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                    rowsOfInt,
                    ienumOfNonNullStr,
                    out _
                )
            )
            Assert.True(
                StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                    rowsOfInt,
                    ienumOfNullableStr,
                    out _
                )
            )

            // Part B: `IChild<T> : IParent<string?>` with `IParent<U>.Deconstruct(out U, out int)` MUST infer
            // `string?` (not non-null `string`), preserving exact selected-method identity.
            let parentOpenClr = loadedAsm.GetType("N5144.IParent`1", throwOnError: true)!!
            let parentClosedClr = parentOpenClr.MakeGenericType(typeof(string))
            let parentDecon = parentClosedClr.GetMethod("Deconstruct", BindingFlags.Public | BindingFlags.Instance)!!
            Assert.True(
                StatementBinderHandleQueries.TryGetHandleBackedDeconstructOutParameterType(
                    iChildOfInt,
                    parentDecon,
                    receiverOffset: 0,
                    outIndex: 0,
                    outArity: 2,
                    out var inheritedOut0
                )
            )
            Assert.NotNull(inheritedOut0)
            Assert.Equal(ReferenceNullabilityKind.Nullable, inheritedOut0.ReferenceNullability)
        } finally {
            if File.Exists(libPath) {
                File.Delete(libPath)
            }
        }
    }

    // -------------------------------------------------------------------------
    // 17. Round-9 review regression tests (Findings 1–4)
    // -------------------------------------------------------------------------

    @Fact
    func Round9_Finding1_GenericInterfaceResource_PreservesSymbolicDeclaringTypeInSyncAndAsyncCleanup() {
        let libPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "GenericIResource5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(libPath, BuildGenericInterfaceResourceImage("GenericIResource5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{libPath})
            let set = resolver.ImageSet!!
            let customMod = set.FindModule("GenericIResource5144")!!
            let ctx = CompilationImportContext(set)

            let iresDef = RequireType(customMod, "N5144.IResource`1")
            let implDef = RequireType(customMod, "N5144.ResourceImpl`1")
            let sourceItem = MakeSourceClass("SourceItem")
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    iresDef,
                    ImmutableArray.Create[TypeSymbol](sourceItem),
                    out var iresOfItem,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    implDef,
                    ImmutableArray.Create[TypeSymbol](sourceItem),
                    out var implOfItem,
                    ctx
                )
            )
            Assert.Null(iresOfItem.ClrType)
            Assert.Null(implOfItem.ClrType)

            // 1. Interface-typed `IResource[SourceItem]`: sync & async MUST NOT convert to `IResource<object>`.
            let ifaceVar = LocalVariableSymbol("r", isReadOnly: true, iresOfItem)
            let syncIfaceDiag = DiagnosticBag()
            Assert.True(
                StatementBinderHandleQueries.TryBuildHandleBackedDisposeCall(
                    ifaceVar,
                    default(TextLocation),
                    resolver,
                    syncIfaceDiag,
                    out var syncIfaceCall
                )
            )
            Assert.Empty(syncIfaceDiag)
            let syncInst = Assert.IsType[BoundImportedInstanceCallExpression](syncIfaceCall)
            Assert.IsType[BoundVariableExpression](syncInst.Receiver)
            Assert.Same(iresOfItem, syncInst.Receiver.Type)

            let asyncIfaceDiag = DiagnosticBag()
            Assert.True(
                StatementBinderHandleQueries.TryBuildHandleBackedDisposeAsyncCall(
                    ifaceVar,
                    default(TextLocation),
                    nil,
                    resolver,
                    asyncIfaceDiag,
                    out var asyncIfaceCall
                )
            )
            Assert.Empty(asyncIfaceDiag)
            let asyncAwait = Assert.IsType[BoundAwaitExpression](asyncIfaceCall)
            let asyncInst = Assert.IsType[BoundImportedInstanceCallExpression](asyncAwait.Expression)
            Assert.IsType[BoundVariableExpression](asyncInst.Receiver)
            Assert.Same(iresOfItem, asyncInst.Receiver.Type)

            // 2. Concrete `ResourceImpl[SourceItem]` implementing explicit `IResource[SourceItem]`:
            // receiver conversion MUST target symbolic `IResource[SourceItem]`, never `IResource<object>`.
            let implVar = LocalVariableSymbol("impl", isReadOnly: true, implOfItem)
            let syncImplDiag = DiagnosticBag()
            Assert.True(
                StatementBinderHandleQueries.TryBuildHandleBackedDisposeCall(
                    implVar,
                    default(TextLocation),
                    resolver,
                    syncImplDiag,
                    out var syncImplCall
                )
            )
            Assert.Empty(syncImplDiag)
            let syncImplInst = Assert.IsType[BoundImportedInstanceCallExpression](syncImplCall)
            let syncImplConv = Assert.IsType[BoundConversionExpression](syncImplInst.Receiver)
            let syncTargetCon = Assert.IsType[ConstructedMetadataTypeSymbol](syncImplConv.Type)
            Assert.Same(iresDef, syncTargetCon.Definition)
            Assert.Same(sourceItem, syncTargetCon.TypeArguments[0])

            let asyncImplDiag = DiagnosticBag()
            Assert.True(
                StatementBinderHandleQueries.TryBuildHandleBackedDisposeAsyncCall(
                    implVar,
                    default(TextLocation),
                    nil,
                    resolver,
                    asyncImplDiag,
                    out var asyncImplCall
                )
            )
            Assert.Empty(asyncImplDiag)
            let asyncImplAwait = Assert.IsType[BoundAwaitExpression](asyncImplCall)
            let asyncImplInst = Assert.IsType[BoundImportedInstanceCallExpression](asyncImplAwait.Expression)
            let asyncImplConv = Assert.IsType[BoundConversionExpression](asyncImplInst.Receiver)
            let asyncTargetCon = Assert.IsType[ConstructedMetadataTypeSymbol](asyncImplConv.Type)
            Assert.Same(iresDef, asyncTargetCon.Definition)
            Assert.Same(sourceItem, asyncTargetCon.TypeArguments[0])
        } finally {
            if File.Exists(libPath) {
                File.Delete(libPath)
            }
        }
    }

    @Fact
    func Round9_Finding2_AnnotatedAllInterfaces_PreservesInheritedNullabilityInForDictForAndAwaitFor() {
        let img = BuildInheritedNullableCollectionsImage("InheritedNullableColls5144")
        let set = BuildImageSetWithCustomImages(img)
        let customMod = set.FindModule("InheritedNullableColls5144")!!
        let ctx = CompilationImportContext(set)

        let rowsDef = RequireType(customMod, "N5144.Rows`1")
        let lookupDef = RequireType(customMod, "N5144.Lookup`1")
        let asyncRowsDef = RequireType(customMod, "N5144.AsyncRows`1")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                rowsDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var rowsOfInt,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                lookupDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var lookupOfInt,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                asyncRowsDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var asyncRowsOfInt,
                ctx
            )
        )
        Assert.Null(rowsOfInt.ClrType)
        Assert.Null(lookupOfInt.ClrType)
        Assert.Null(asyncRowsOfInt.ClrType)

        // 1. `for` over `Rows<T> : List<string?>` MUST preserve `string?`.
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedForRangeShape(
                rowsOfInt,
                out var rowsKind,
                out _,
                out var rowsVal
            )
        )
        Assert.Equal(ForRangeKind.Enumerable, rowsKind)
        Assert.Equal(ReferenceNullabilityKind.Nullable, rowsVal.ReferenceNullability)

        // 2. Dictionary `for` over `Lookup<T> : Dictionary<string, string?>` MUST preserve `(string, string?)`.
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedForRangeShape(
                lookupOfInt,
                out var dictKind,
                out var dictKey,
                out var dictVal
            )
        )
        Assert.Equal(ForRangeKind.Dictionary, dictKind)
        Assert.Equal(ReferenceNullabilityKind.NotNull, dictKey.ReferenceNullability)
        Assert.Equal(ReferenceNullabilityKind.Nullable, dictVal.ReferenceNullability)

        // 3. `await for` over `AsyncRows<T> : IAsyncEnumerable<string?>` MUST preserve `string?`.
        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedAsyncEnumerableElementType(asyncRowsOfInt, out var asyncElem)
        )
        Assert.Equal(ReferenceNullabilityKind.Nullable, asyncElem.ReferenceNullability)
    }

    @Fact
    func Round9_Finding3_PatternEnumerable_GetEnumeratorReturnNullability_PreservedForSyncAndAsyncCurrent() {
        let img = BuildPatternReturnNullableEnumeratorsImage("PatternRetNullEnum5144")
        let set = BuildImageSetWithCustomImages(img)
        let customMod = set.FindModule("PatternRetNullEnum5144")!!

        let syncSeq = RequireType(customMod, "N5144.SyncSeq")
        let asyncSeq = RequireType(customMod, "N5144.AsyncSeq")
        Assert.Null(syncSeq.ClrType)
        Assert.Null(asyncSeq.ClrType)

        // Sync pattern `SyncEnumerator<string?> GetEnumerator()` -> `T Current` MUST be `string?`.
        Assert.True(
            StatementBinderHandleQueries.TryResolveHandleBackedForRangeShape(
                syncSeq,
                out var syncKind,
                out _,
                out var syncElem
            )
        )
        Assert.Equal(ForRangeKind.PatternEnumerator, syncKind)
        Assert.Equal(ReferenceNullabilityKind.Nullable, syncElem.ReferenceNullability)

        // Async pattern `AsyncEnumerator<string?> GetAsyncEnumerator()` -> `T Current` MUST be `string?`.
        Assert.True(
            StatementBinderHandleQueries.TryGetHandleBackedAsyncEnumerableElementType(asyncSeq, out var asyncElem)
        )
        Assert.Equal(ReferenceNullabilityKind.Nullable, asyncElem.ReferenceNullability)
    }

    @Fact
    func Round9_Finding4_ExtensionDeconstruct_SourceClassImplementingHandleBackedIDisposable_SatisfiesConstraint() {
        let libPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconSrcIDisp5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(
                libPath,
                BuildInterfaceConstrainedExtensionDeconstructImage("ExtDeconSrcIDisp5144", "System", "IDisposable")
            )
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{libPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            let idisposableDef = RequireType(coreLib, "System.IDisposable")
            Assert.Null(idisposableDef.ClrType)

            let sourceResource = MakeSourceClass("SourceResource")
            sourceResource.SetImplementedClrInterfaces(ImmutableArray.Create[TypeSymbol](idisposableDef))
            let plainClass = MakeSourceClass("PlainClass")

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](sourceResource),
                    out var ienumOfResource,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](plainClass),
                    out var ienumOfPlain,
                    ctx
                )
            )
            Assert.Null(ienumOfResource.ClrType)
            Assert.Null(ienumOfPlain.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(xs object) { let (first, count) = xs }", "r9f4.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive: source `SourceResource : handle-backed IDisposable` MUST satisfy `where T : IDisposable`.
            let okScope = BoundScope(nil, resolver)
            let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let okBinder = GSharpBinder(okScope, function: nil)
            let okStmtBinder = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
            let okParam = ParameterSymbol("xs", ienumOfResource)
            Assert.True(
                okStmtBinder.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, okParam),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var okStmts
                )
            )
            Assert.Empty(okBinder.Diagnostics)
            let okDecls = okStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, okDecls.Length)
            Assert.Same(sourceResource, okDecls[0].Variable.Type)
            Assert.Equal(TypeSymbol.Int32, okDecls[1].Variable.Type)

            // Negative: source `PlainClass` (does NOT implement IDisposable) MUST remain rejected.
            let badScope = BoundScope(nil, resolver)
            let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder = GSharpBinder(badScope, function: nil)
            let badStmtBinder = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
            let badParam = ParameterSymbol("xs", ienumOfPlain)
            Assert.False(
                badStmtBinder.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, badParam),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
        } finally {
            if File.Exists(libPath) {
                File.Delete(libPath)
            }
        }
    }

    // -------------------------------------------------------------------------
    // 18. Round-10 review regression tests (Findings 1–4)
    // -------------------------------------------------------------------------

    @Fact
    func Round10_Finding1_ValueStructAndRefStructGenericResource_UseUnboxedConstrainedDispatchWithSymbolicInterface() {
        let libPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ValRefStructIRes5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(libPath, BuildValueAndRefStructGenericResourceImage("ValRefStructIRes5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{libPath})
            let set = resolver.ImageSet!!
            let customMod = set.FindModule("ValRefStructIRes5144")!!
            let ctx = CompilationImportContext(set)

            let iresDef = RequireType(customMod, "N5144.IResource`1")
            let valStructDef = RequireType(customMod, "N5144.MutableStructResource`1")
            let refStructDef = RequireType(customMod, "N5144.RefStructResource`1")
            Assert.True(refStructDef.IsByRefLike)

            let sourceItem = MakeSourceClass("SourceItem")
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    valStructDef,
                    ImmutableArray.Create[TypeSymbol](sourceItem),
                    out var valOfItem,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    refStructDef,
                    ImmutableArray.Create[TypeSymbol](sourceItem),
                    out var refOfItem,
                    ctx
                )
            )
            Assert.Null(valOfItem.ClrType)
            Assert.Null(refOfItem.ClrType)

            // 1. Mutable struct `MutableStructResource[SourceItem]`: sync & async MUST stay unboxed
            // (`BoundVariableExpression`, no `BoundConversionExpression`) and carry `IResource[SourceItem]`
            // via `ConstrainedInterfaceType`.
            let valVar = LocalVariableSymbol("r", isReadOnly: false, valOfItem)
            let syncValDiag = DiagnosticBag()
            Assert.True(
                StatementBinderHandleQueries.TryBuildHandleBackedDisposeCall(
                    valVar,
                    default(TextLocation),
                    resolver,
                    syncValDiag,
                    out var syncValCall
                )
            )
            Assert.Empty(syncValDiag)
            let syncValInst = Assert.IsType[BoundImportedInstanceCallExpression](syncValCall)
            Assert.IsType[BoundVariableExpression](syncValInst.Receiver)
            Assert.Same(valOfItem, syncValInst.Receiver.Type)
            let syncValIface = Assert.IsType[ConstructedMetadataTypeSymbol](syncValInst.ConstrainedInterfaceType)
            Assert.Same(iresDef, syncValIface.Definition)
            Assert.Same(sourceItem, syncValIface.TypeArguments[0])

            let asyncValDiag = DiagnosticBag()
            Assert.True(
                StatementBinderHandleQueries.TryBuildHandleBackedDisposeAsyncCall(
                    valVar,
                    default(TextLocation),
                    nil,
                    resolver,
                    asyncValDiag,
                    out var asyncValCall
                )
            )
            Assert.Empty(asyncValDiag)
            let asyncValAwait = Assert.IsType[BoundAwaitExpression](asyncValCall)
            let asyncValInst = Assert.IsType[BoundImportedInstanceCallExpression](asyncValAwait.Expression)
            Assert.IsType[BoundVariableExpression](asyncValInst.Receiver)
            Assert.Same(valOfItem, asyncValInst.Receiver.Type)
            let asyncValIface = Assert.IsType[ConstructedMetadataTypeSymbol](asyncValInst.ConstrainedInterfaceType)
            Assert.Same(iresDef, asyncValIface.Definition)
            Assert.Same(sourceItem, asyncValIface.TypeArguments[0])

            // 2. `ref struct RefStructResource[SourceItem]`: MUST NOT wrap in boxing conversion; keeps
            // unboxed `BoundVariableExpression` + symbolic `ConstrainedInterfaceType`.
            let refVar = LocalVariableSymbol("rs", isReadOnly: false, refOfItem)
            let syncRefDiag = DiagnosticBag()
            Assert.True(
                StatementBinderHandleQueries.TryBuildHandleBackedDisposeCall(
                    refVar,
                    default(TextLocation),
                    resolver,
                    syncRefDiag,
                    out var syncRefCall
                )
            )
            Assert.Empty(syncRefDiag)
            let syncRefInst = Assert.IsType[BoundImportedInstanceCallExpression](syncRefCall)
            Assert.IsType[BoundVariableExpression](syncRefInst.Receiver)
            let syncRefIface = Assert.IsType[ConstructedMetadataTypeSymbol](syncRefInst.ConstrainedInterfaceType)
            Assert.Same(iresDef, syncRefIface.Definition)
            Assert.Same(sourceItem, syncRefIface.TypeArguments[0])

            // 3. End-to-end PE emission of `using` over `MutableStructResource[SourceItem]`:
            // MUST emit `constrained.` + `callvirt` with MemberRef parent referencing `SourceItem` (no `box`!).
            let source = "package Test5144\nimport N5144\npublic class SourceItem {}\npublic func Use(r MutableStructResource[SourceItem]) {\n    using let local = r\n}\n"
            let tree = SyntaxTree.Parse(SourceText.From(source, "r10f1_emit.gs"))
            using let compilation = Compilation(resolver, ownsReferences: false, tree)
            using let peStream = MemoryStream()
            let emitResult = compilation.Emit(peStream, nil, nil, "R10F1Emit5144", "1.0.0.0")
            Assert.True(
                emitResult.Success,
                string.Join("\n", emitResult.Diagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}"))
            )
            peStream.Position = 0
            using let peReader = PEReader(peStream)
            let mdReader = peReader.GetMetadataReader()
            var sawDisposeMemberRefWithSourceItem = false
            for mrHandle in mdReader.MemberReferences {
                let mr = mdReader.GetMemberReference(mrHandle)
                if mdReader.GetString(mr.Name) == "Dispose" && mr.Parent.Kind == HandleKind.TypeSpecification {
                    let ts = mdReader.GetTypeSpecification(cast[TypeSpecificationHandle](mr.Parent))
                    let blobBytes = mdReader.GetBlobBytes(ts.Signature)
                    // Signature contains ELEMENT_TYPE_GENERICINST (0x15) referencing local TypeDef SourceItem
                    // rather than ELEMENT_TYPE_OBJECT (0x1C).
                    if blobBytes.Length > 0 && blobBytes[0] == 0x15 && !blobBytes.Contains(uint8(0x1C)) {
                        sawDisposeMemberRefWithSourceItem = true
                    }
                }
            }
            Assert.True(
                sawDisposeMemberRefWithSourceItem,
                "Expected emitted Dispose MemberRef parented at IResource<SourceItem>, not IResource<object>."
            )
            // Verify the `Use` method body contains NO `box` opcode (0x8C) and DOES contain `constrained.` (0xFE 0x16).
            var checkedUseMethod = false
            for mHandle in mdReader.MethodDefinitions {
                let mDef = mdReader.GetMethodDefinition(mHandle)
                if mdReader.GetString(mDef.Name) == "Use" {
                    let ilBytes = peReader.GetMethodBody(mDef.RelativeVirtualAddress).GetILBytes()!!
                    var sawConstrained = false
                    var sawBox = false
                    for var i = 0; i < ilBytes.Length; i++ {
                        if ilBytes[i] == 0xFE && i + 1 < ilBytes.Length && ilBytes[i + 1] == 0x16 {
                            sawConstrained = true
                        }
                        if ilBytes[i] == 0x8C {
                            sawBox = true
                        }
                    }
                    Assert.True(sawConstrained, "Expected constrained. prefix on value-type interface Dispose call.")
                    Assert.False(sawBox, "Value-type resource Dispose must NOT box the receiver.")
                    checkedUseMethod = true
                }
            }
            Assert.True(checkedUseMethod)
        } finally {
            if File.Exists(libPath) {
                File.Delete(libPath)
            }
        }
    }

    @Fact
    func Round10_Finding2_ExternalFakeIDisposableAndIAsyncDisposableNamesake_DoesNotHijackCleanup() {
        let fakePath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "FakeDispNamesake5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(fakePath, BuildFakeDisposableAndAsyncDisposableNamesakeImage("FakeDispNamesake5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{fakePath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!

            // Confirm name-only resolution picks the fake DLL (proving the exact hijack hazard).
            Assert.True(
                resolver.TryResolveType("System.IDisposable", requireExternalVisibility: false, out var fakeIdisp)
            )
            Assert.Equal("FakeDispNamesake5144", fakeIdisp.Assembly.GetName().Name)
            Assert.True(
                resolver.TryResolveType("System.IAsyncDisposable", requireExternalVisibility: false, out var fakeIasync)
            )
            Assert.Equal("FakeDispNamesake5144", fakeIasync.Assembly.GetName().Name)

            // 1. Handle-backed `System.IO.MemoryStream`: BOTH sync & async cleanup MUST target genuine corelib
            // interfaces, NEVER `FakeDispNamesake5144`.
            let memStreamDef = RequireType(coreLib, "System.IO.MemoryStream")
            Assert.Null(memStreamDef.ClrType)
            let msVar = LocalVariableSymbol("ms", isReadOnly: true, memStreamDef)

            let msSyncDiag = DiagnosticBag()
            Assert.True(
                StatementBinderHandleQueries.TryBuildHandleBackedDisposeCall(
                    msVar,
                    default(TextLocation),
                    resolver,
                    msSyncDiag,
                    out var msSyncCall
                )
            )
            Assert.Empty(msSyncDiag)
            let msSyncInst = Assert.IsType[BoundImportedInstanceCallExpression](msSyncCall)
            Assert.NotEqual("FakeDispNamesake5144", msSyncInst.Method.DeclaringType!!.Assembly.GetName().Name)

            let msAsyncDiag = DiagnosticBag()
            Assert.True(
                StatementBinderHandleQueries.TryBuildHandleBackedDisposeAsyncCall(
                    msVar,
                    default(TextLocation),
                    nil,
                    resolver,
                    msAsyncDiag,
                    out var msAsyncCall
                )
            )
            Assert.Empty(msAsyncDiag)
            let msAsyncInst = Assert.IsType[BoundImportedInstanceCallExpression](
                Assert.IsType[BoundAwaitExpression](msAsyncCall).Expression
            )
            Assert.NotEqual("FakeDispNamesake5144", msAsyncInst.Method.DeclaringType!!.Assembly.GetName().Name)

            // 2. Source resource implementing handle-backed corelib IDisposable & IAsyncDisposable:
            // BOTH sync & async cleanup MUST target genuine corelib interfaces, NEVER `FakeDispNamesake5144`.
            let coreIdispDef = RequireType(coreLib, "System.IDisposable")
            let coreIasyncDef = RequireType(coreLib, "System.IAsyncDisposable")
            let srcRes = MakeSourceClass("GenuineSourceResource")
            srcRes.SetImplementedClrInterfaces(ImmutableArray.Create[TypeSymbol](coreIdispDef, coreIasyncDef))
            let srcVar = LocalVariableSymbol("sr", isReadOnly: true, srcRes)

            let srcSyncDiag = DiagnosticBag()
            Assert.True(
                StatementBinderHandleQueries.TryBuildHandleBackedDisposeCall(
                    srcVar,
                    default(TextLocation),
                    resolver,
                    srcSyncDiag,
                    out var srcSyncCall
                )
            )
            Assert.Empty(srcSyncDiag)
            let srcSyncInst = Assert.IsType[BoundImportedInstanceCallExpression](srcSyncCall)
            Assert.NotEqual("FakeDispNamesake5144", srcSyncInst.Method.DeclaringType!!.Assembly.GetName().Name)

            let srcAsyncDiag = DiagnosticBag()
            Assert.True(
                StatementBinderHandleQueries.TryBuildHandleBackedDisposeAsyncCall(
                    srcVar,
                    default(TextLocation),
                    nil,
                    resolver,
                    srcAsyncDiag,
                    out var srcAsyncCall
                )
            )
            Assert.Empty(srcAsyncDiag)
            let srcAsyncInst = Assert.IsType[BoundImportedInstanceCallExpression](
                Assert.IsType[BoundAwaitExpression](srcAsyncCall).Expression
            )
            Assert.NotEqual("FakeDispNamesake5144", srcAsyncInst.Method.DeclaringType!!.Assembly.GetName().Name)
        } finally {
            if File.Exists(fakePath) {
                File.Delete(fakePath)
            }
        }
    }

    @Fact
    func Round10_Finding3_ExtensionDeconstruct_InterfaceConstrainedTypeParam_RejectedForClassConstraint() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconTpClassCstr5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildClassConstrainedExtensionDeconstructImage("ExtDeconTpClassCstr5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            let idisposableDef = RequireType(coreLib, "System.IDisposable")

            // U : IDisposable (interface-only bound — can be instantiated with a struct, does NOT prove `class`!)
            let tpIfaceOnly = TypeParameterSymbol("U", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
            tpIfaceOnly.ClrInterfaceConstraint = idisposableDef
            tpIfaceOnly.MetadataConstraintTypes = ImmutableArray.Create[TypeSymbol](idisposableDef)

            // R : class (positive reference-type proof)
            let tpClass = TypeParameterSymbol("R", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
            tpClass.HasReferenceTypeConstraint = true

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](tpIfaceOnly),
                    out var ienumOfU,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](tpClass),
                    out var ienumOfR,
                    ctx
                )
            )
            Assert.Null(ienumOfU.ClrType)
            Assert.Null(ienumOfR.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(xs object) { let (first, count) = xs }", "r10f3.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Negative: U : IDisposable MUST be rejected for `where T : class`.
            let badScope = BoundScope(nil, resolver)
            let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder = GSharpBinder(badScope, function: nil)
            let badStmtBinder = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
            let badParam = ParameterSymbol("xs", ienumOfU)
            Assert.False(
                badStmtBinder.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, badParam),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )

            // Positive: R : class MUST be accepted for `where T : class`.
            let goodScope = BoundScope(nil, resolver)
            let _ = goodScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let goodBinder = GSharpBinder(goodScope, function: nil)
            let goodStmtBinder = cast[StatementBinder](stmtField.GetValue(goodBinder)!!)
            let goodParam = ParameterSymbol("xs", ienumOfR)
            Assert.True(
                goodStmtBinder.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, goodParam),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var goodStmts
                )
            )
            Assert.Empty(goodBinder.Diagnostics)
            let decls = goodStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, decls.Length)
            Assert.Same(tpClass, decls[0].Variable.Type)
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round10_Finding4_ExtensionDeconstruct_NestedCovariantGenericConstraint_AcceptsListOfIEnumerableStringForIEnumerableOfIEnumerableObject() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconNestedCov5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(
                extLibPath,
                BuildNestedCovariantIEnumerableObjectConstraintImage("ExtDeconNestedCov5144")
            )
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
            let stringDef = RequireType(coreLib, "System.String")
            let intDef = RequireType(coreLib, "System.Int32")

            // Build U = List<IEnumerable<string>>, List<IEnumerable<string?>>, List<IEnumerable<string!>>, List<IEnumerable<int>>
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var ieStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringDef)),
                    out var ieNullableStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](PlatformTypeSymbol.Get(stringDef)),
                    out var iePlatformStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](intDef),
                    out var ieInt,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](ieStr),
                    out var listIeStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](ieNullableStr),
                    out var listIeNullableStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](iePlatformStr),
                    out var listIePlatformStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](ieInt),
                    out var listIeInt,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](listIeStr),
                    out var okReceiver,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](listIeNullableStr),
                    out var badNullableReceiver,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](listIePlatformStr),
                    out var badPlatformReceiver,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](listIeInt),
                    out var badValReceiver,
                    ctx
                )
            )

            let tree = SyntaxTree.Parse(SourceText.From("func Use(xs object) { let (first, count) = xs }", "r10f4.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive: List<IEnumerable<string>> satisfies `where U : IEnumerable<IEnumerable<object>>`.
            let okScope = BoundScope(nil, resolver)
            let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let okBinder = GSharpBinder(okScope, function: nil)
            let okStmtBinder = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
            Assert.True(
                okStmtBinder.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("xs", okReceiver)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var okStmts
                )
            )
            Assert.Empty(okBinder.Diagnostics)
            Assert.Equal(2, okStmts.OfType[BoundVariableDeclaration]().Count())

            // Negatives: nested nullable, nested platform, and value-type variance MUST all remain rejected.
            for badRec in[]TypeSymbol{badNullableReceiver, badPlatformReceiver, badValReceiver} {
                let badScope = BoundScope(nil, resolver)
                let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
                let badBinder = GSharpBinder(badScope, function: nil)
                let badStmtBinder = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
                Assert.False(
                    badStmtBinder.TryBindImportedDeconstruct(
                        BoundVariableExpression(nil, ParameterSymbol("xs", badRec)),
                        deconStmt.Identifiers,
                        deconStmt.Location,
                        isReadOnly: true,
                        out _
                    )
                )
            }
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    // -------------------------------------------------------------------------
    // 19. Round-11 review regression tests (Findings 1–3)
    // -------------------------------------------------------------------------

    @Fact
    func Round11_Finding1_ExtensionDeconstruct_ByRefLikeReceiver_DoesNotBypassBoxingDiagnostic() {
        let libPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "RefStructExtDecon5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(libPath, BuildByRefLikeInterfaceExtensionDeconstructImage("RefStructExtDecon5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{libPath})
            let set = resolver.ImageSet!!
            let customMod = set.FindModule("RefStructExtDecon5144")!!

            let iresDef = RequireType(customMod, "N5144.IResource")
            let refResDef = RequireType(customMod, "N5144.RefRes")
            let normalResDef = RequireType(customMod, "N5144.NormalRes")
            Assert.True(refResDef.IsByRefLike)
            Assert.Null(refResDef.ClrType)
            Assert.Null(normalResDef.ClrType)

            // Direct helper check: ref struct MUST decline boxing shortcut, while ordinary struct accepts it.
            Assert.False(
                StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                    refResDef,
                    iresDef,
                    out _
                )
            )
            Assert.True(
                StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                    normalResDef,
                    iresDef,
                    out var normalNeedsBoxing
                )
            )
            Assert.True(normalNeedsBoxing)

            // End-to-end TryBindImportedDeconstruct on ref struct R : IResource MUST report boxing diagnostic
            // through BindConversion instead of silently emitting an illegal box conversion.
            let tree = SyntaxTree.Parse(SourceText.From("func Use(r object) { let (x, y) = r }", "r11f1.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            let badScope = BoundScope(nil, resolver)
            let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder = GSharpBinder(badScope, function: nil)
            let badStmtBinder = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
            let _ = badStmtBinder.TryBindImportedDeconstruct(
                BoundVariableExpression(nil, ParameterSymbol("r", refResDef)),
                deconStmt.Identifiers,
                deconStmt.Location,
                isReadOnly: true,
                out _
            )
            Assert.NotEmpty(badBinder.Diagnostics)

            // Ordinary value struct NormalRes : IResource MUST still bind cleanly with 0 diagnostics.
            let goodScope = BoundScope(nil, resolver)
            let _ = goodScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let goodBinder = GSharpBinder(goodScope, function: nil)
            let goodStmtBinder = cast[StatementBinder](stmtField.GetValue(goodBinder)!!)
            Assert.True(
                goodStmtBinder.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("r", normalResDef)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
            Assert.Empty(goodBinder.Diagnostics)
        } finally {
            if File.Exists(libPath) {
                File.Delete(libPath)
            }
        }
    }

    @Fact
    func Round11_Finding2_TryGetIndexableElementType_KeyedCollection_ResolvesStringNotInt32() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let binder = CreateStatementBinderForTests(resolver)
        let tryGetIdxMethod = typeof(StatementBinder).GetMethod(
            "GetElementOrIndexerTypeOf",
            BindingFlags.Instance | BindingFlags.NonPublic
        )!!

        // 1. Closed legacy ImportedTypeSymbol for KeyedCollection<int, string>: MUST resolve string, NOT int32.
        let legacyKeyed = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(System.Collections.ObjectModel.KeyedCollection[int32, string]),
            NullabilityFreeReason.TypeLiteral
        )
        let legacyElem = cast[TypeSymbol?](tryGetIdxMethod.Invoke(binder, []object? {legacyKeyed}))
        Assert.NotNull(legacyElem)
        Assert.Equal(TypeSymbol.String, legacyElem)

        // 2. Handle-backed ConstructedMetadataTypeSymbol for KeyedCollection<int32, string>: MUST resolve string, NOT int32.
        let keyedResolved = set.TryResolveName("System.Collections.ObjectModel.KeyedCollection`2")
        Assert.NotNull(keyedResolved)
        let keyedDef = set.GetTypeSymbol(keyedResolved!!)!!
        let ctx = CompilationImportContext(set)
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                keyedDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String),
                out var handleKeyed,
                ctx
            )
        )
        Assert.Null(handleKeyed.ClrType)
        let handleElem = cast[TypeSymbol?](tryGetIdxMethod.Invoke(binder, []object? {handleKeyed}))
        Assert.NotNull(handleElem)
        Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(TypeSymbol.String, handleElem))
        Assert.False(StatementBinderHandleQueries.AreSameImportedRuntimeType(TypeSymbol.Int32, handleElem))
    }

    @Fact
    func Round11_Finding3_ExtensionDeconstruct_DependentBoundWhereTColonU_ProjectsThroughAnnotatedHierarchy() {
        let libPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "DependentBoundWhereTU5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(libPath, BuildDependentBoundWhereTColonUDeconstructImage("DependentBoundWhereTU5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{libPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let customMod = set.FindModule("DependentBoundWhereTU5144")!!
            let ctx = CompilationImportContext(set)

            let pairDef = RequireType(customMod, "N5144.Pair`2")
            let rowsDef = RequireType(customMod, "N5144.Rows`1")
            let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
            let ilistDef = RequireType(coreLib, "System.Collections.Generic.IList`1")
            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            let stringDef = RequireType(coreLib, "System.String")
            let objectDef = RequireType(coreLib, "System.Object")

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    rowsDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var rowsOfStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ilistDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var ilistOfStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var listOfStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](objectDef),
                    out var ienumOfObj,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var ienumOfStr,
                    ctx
                )
            )
            let strVec = set.GetArray(stringDef)
            let nullableStrVec = set.GetArray(NullableTypeSymbol.Get(stringDef))

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    pairDef,
                    ImmutableArray.Create[TypeSymbol](rowsOfStr, ilistOfStr),
                    out var badRowsPair,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    pairDef,
                    ImmutableArray.Create[TypeSymbol](listOfStr, ienumOfObj),
                    out var goodCovPair,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    pairDef,
                    ImmutableArray.Create[TypeSymbol](strVec, ienumOfObj),
                    out var goodArrPair,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    pairDef,
                    ImmutableArray.Create[TypeSymbol](nullableStrVec, ienumOfStr),
                    out var badArrPair,
                    ctx
                )
            )

            let tree = SyntaxTree.Parse(SourceText.From("func Use(p object) { let (first, count) = p }", "r11f3.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Negative 1: Rows<string> (: List<string?>) MUST NOT satisfy `where T : U` for U = IList<string>.
            let badScope1 = BoundScope(nil, resolver)
            let _ = badScope1.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder1 = GSharpBinder(badScope1, function: nil)
            let badStmt1 = cast[StatementBinder](stmtField.GetValue(badBinder1)!!)
            Assert.False(
                badStmt1.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("p", badRowsPair)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )

            // Negative 2: string?[] MUST NOT satisfy `where T : U` for U = IEnumerable<string>.
            let badScope2 = BoundScope(nil, resolver)
            let _ = badScope2.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder2 = GSharpBinder(badScope2, function: nil)
            let badStmt2 = cast[StatementBinder](stmtField.GetValue(badBinder2)!!)
            Assert.False(
                badStmt2.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("p", badArrPair)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )

            // Positive 1: List<string> MUST satisfy `where T : U` for U = IEnumerable<object>.
            let goodScope1 = BoundScope(nil, resolver)
            let _ = goodScope1.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let goodBinder1 = GSharpBinder(goodScope1, function: nil)
            let goodStmt1 = cast[StatementBinder](stmtField.GetValue(goodBinder1)!!)
            Assert.True(
                goodStmt1.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("p", goodCovPair)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
            Assert.Empty(goodBinder1.Diagnostics)

            // Positive 2: string[] MUST satisfy `where T : U` for U = IEnumerable<object>.
            let goodScope2 = BoundScope(nil, resolver)
            let _ = goodScope2.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let goodBinder2 = GSharpBinder(goodScope2, function: nil)
            let goodStmt2 = cast[StatementBinder](stmtField.GetValue(goodBinder2)!!)
            Assert.True(
                goodStmt2.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("p", goodArrPair)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
            Assert.Empty(goodBinder2.Diagnostics)
        } finally {
            if File.Exists(libPath) {
                File.Delete(libPath)
            }
        }
    }

    // -------------------------------------------------------------------------
    // 20. Round-12 review regression tests (Findings 1–2)
    // -------------------------------------------------------------------------

    @Fact
    func Round12_Finding1_TypeMatchesOrImplementsClrInterface_And_TypeDerivesFromClrClass_HandleMetadataArrays() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let stringDef = RequireType(coreLib, "System.String")

        let vecArr = set.GetArray(stringDef)
        let nonVecArr = set.GetNonVectorArray(stringDef)
        Assert.Null(vecArr.ClrType)
        Assert.Null(nonVecArr.ClrType)

        // Vector MetadataArrayTypeSymbol implements both non-generic IEnumerable and generic IEnumerable<T>,
        // and derives from System.Array and System.Object.
        Assert.True(
            StatementBinderHandleQueries.TypeMatchesOrImplementsClrInterface(
                vecArr,
                typeof(System.Collections.IEnumerable),
                (_, _) -> false
            )
        )
        Assert.True(
            StatementBinderHandleQueries.TypeMatchesOrImplementsClrInterface(
                vecArr,
                typeof(IEnumerable[object]).GetGenericTypeDefinition(),
                (_, _) -> false
            )
        )
        Assert.False(
            StatementBinderHandleQueries.TypeMatchesOrImplementsClrInterface(
                vecArr,
                typeof(IDisposable),
                (_, _) -> false
            )
        )
        // Non-vector array implements non-generic IEnumerable, NOT generic IEnumerable<T>.
        Assert.True(
            StatementBinderHandleQueries.TypeMatchesOrImplementsClrInterface(
                nonVecArr,
                typeof(System.Collections.IEnumerable),
                (_, _) -> false
            )
        )
        Assert.False(
            StatementBinderHandleQueries.TypeMatchesOrImplementsClrInterface(
                nonVecArr,
                typeof(IEnumerable[object]).GetGenericTypeDefinition(),
                (_, _) -> false
            )
        )
        // Array class derivation.
        Assert.True(StatementBinderHandleQueries.TypeDerivesFromClrClass(vecArr, typeof(Array), (_, _) -> false))
        Assert.True(StatementBinderHandleQueries.TypeDerivesFromClrClass(vecArr, typeof(object), (_, _) -> false))
        Assert.False(StatementBinderHandleQueries.TypeDerivesFromClrClass(vecArr, typeof(Exception), (_, _) -> false))
    }

    @Fact
    func Round12_Finding2_TryIsMetadataNullConstantStaticField_IgnoresInternalAndProtectedNullConstantsHidingPublicBase() {
        let img = BuildHidingNonPublicNullConstImage("HidingNullConst5144")
        let set = BuildImageSetWithCustomImages(img)
        let customMod = set.FindModule("HidingNullConst5144")!!

        let derivedInternal = RequireType(customMod, "N5144.DerivedInternal")
        let derivedProtected = RequireType(customMod, "N5144.DerivedProtected")
        let publicNullHolder = RequireType(customMod, "N5144.PublicNullHolder")
        Assert.Null(derivedInternal.ClrType)
        Assert.Null(derivedProtected.ClrType)

        // Internal (Assembly=3) and protected (Family=4) null constants MUST NOT shadow Base's public non-null
        // constant "Marker" (FieldAttributes.Public is 6, a masked enum value, not a standalone bit!).
        Assert.True(
            StatementBinderHandleQueries.TryIsMetadataNullConstantStaticField(
                derivedInternal,
                "Marker",
                out var internalIsNull
            )
        )
        Assert.False(internalIsNull)

        Assert.True(
            StatementBinderHandleQueries.TryIsMetadataNullConstantStaticField(
                derivedProtected,
                "Marker",
                out var protectedIsNull
            )
        )
        Assert.False(protectedIsNull)

        // Genuine public static literal null constant MUST still report true.
        Assert.True(
            StatementBinderHandleQueries.TryIsMetadataNullConstantStaticField(
                publicNullHolder,
                "NullMarker",
                out var publicIsNull
            )
        )
        Assert.True(publicIsNull)
    }

    // -------------------------------------------------------------------------
    // 21. Round-13 review regression test (Finding 1)
    // -------------------------------------------------------------------------

    @Fact
    func Round13_Finding1_GetElementOrIndexerTypeOf_ResolvesLegacyAndHandleBackedEnumerablesWithoutIndexers() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let binder = CreateStatementBinderForTests(resolver)
        let getElemMethod = typeof(StatementBinder).GetMethod(
            "GetElementOrIndexerTypeOf",
            BindingFlags.Instance | BindingFlags.NonPublic
        )!!
        let itemClass = MakeSourceClass("Item")

        // 1. Legacy symbolic ImportedTypeSymbol for ImmutableHashSet[Item], HashSet[Item], Queue[Item] (no indexers).
        let legacyImmSet = ImportedTypeSymbol.GetConstructed(
            typeof(ImmutableHashSet[object]),
            typeof(ImmutableHashSet[object]).GetGenericTypeDefinition(),
            ImmutableArray.Create[TypeSymbol](itemClass)
        )
        let legacyHashSet = ImportedTypeSymbol.GetConstructed(
            typeof(HashSet[object]),
            typeof(HashSet[object]).GetGenericTypeDefinition(),
            ImmutableArray.Create[TypeSymbol](itemClass)
        )
        let legacyQueue = ImportedTypeSymbol.GetConstructed(
            typeof(Queue[object]),
            typeof(Queue[object]).GetGenericTypeDefinition(),
            ImmutableArray.Create[TypeSymbol](itemClass)
        )
        Assert.Same(itemClass, cast[TypeSymbol?](getElemMethod.Invoke(binder, []object? {legacyImmSet})))
        Assert.Same(itemClass, cast[TypeSymbol?](getElemMethod.Invoke(binder, []object? {legacyHashSet})))
        Assert.Same(itemClass, cast[TypeSymbol?](getElemMethod.Invoke(binder, []object? {legacyQueue})))

        // 2. Closed legacy HashSet<string> and Queue<int32>.
        let closedHashSet = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(HashSet[string]),
            NullabilityFreeReason.TypeLiteral
        )
        let closedQueue = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(Queue[int32]),
            NullabilityFreeReason.TypeLiteral
        )
        Assert.Equal(TypeSymbol.String, cast[TypeSymbol?](getElemMethod.Invoke(binder, []object? {closedHashSet})))
        Assert.Equal(TypeSymbol.Int32, cast[TypeSymbol?](getElemMethod.Invoke(binder, []object? {closedQueue})))

        // 3. Handle-backed ConstructedMetadataTypeSymbol for ImmutableHashSet[Item], HashSet[Item], Queue[Item].
        let ctx = CompilationImportContext(set)
        let immSetDef = set.GetTypeSymbol(set.TryResolveName("System.Collections.Immutable.ImmutableHashSet`1")!!)!!
        let hashSetDef = set.GetTypeSymbol(set.TryResolveName("System.Collections.Generic.HashSet`1")!!)!!
        let queueDef = set.GetTypeSymbol(set.TryResolveName("System.Collections.Generic.Queue`1")!!)!!
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                immSetDef,
                ImmutableArray.Create[TypeSymbol](itemClass),
                out var mdImmSet,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                hashSetDef,
                ImmutableArray.Create[TypeSymbol](itemClass),
                out var mdHashSet,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                queueDef,
                ImmutableArray.Create[TypeSymbol](itemClass),
                out var mdQueue,
                ctx
            )
        )
        Assert.Null(mdImmSet.ClrType)
        Assert.Same(itemClass, cast[TypeSymbol?](getElemMethod.Invoke(binder, []object? {mdImmSet})))
        Assert.Same(itemClass, cast[TypeSymbol?](getElemMethod.Invoke(binder, []object? {mdHashSet})))
        Assert.Same(itemClass, cast[TypeSymbol?](getElemMethod.Invoke(binder, []object? {mdQueue})))

        // 4. Non-enumerable non-indexable generic KeyValuePair<int32, string> MUST still return nil (no arbitrary genArgs[0]).
        let kvpDef = RequireType(coreLib, "System.Collections.Generic.KeyValuePair`2")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                kvpDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String),
                out var mdKvp,
                ctx
            )
        )
        let legacyKvp = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(KeyValuePair[int32, string]),
            NullabilityFreeReason.TypeLiteral
        )
        Assert.Null(cast[TypeSymbol?](getElemMethod.Invoke(binder, []object? {mdKvp})))
        Assert.Null(cast[TypeSymbol?](getElemMethod.Invoke(binder, []object? {legacyKvp})))

        // 5. End-to-end narrowing invalidation in default `mlc` mode: `string.Join(",", set)` on sealed
        // `ImmutableHashSet[Item]` invokes `Item.ToString()`, which mutates `holder.Name = nil`, so
        // dereferencing `holder.Name.Length` after `string.Join` MUST report GS0159!
        let source = `
package Test5144
import System
import System.Collections.Immutable

public class Holder {
    public var Name string? = "ok"
}

public class Item {
    private let holder Holder
    public init(holder Holder) {
        this.holder = holder
    }
    public override func ToString() string {
        this.holder.Name = nil
        return "item"
    }
}

public func Check(holder Holder, items ImmutableHashSet[Item]) int32 {
    if holder.Name != nil {
        var i = 0
        for i < 2 {
            let _ = string.Join(",", items)
            let n = holder.Name.Length
            i += n + 1
        }
    }
    return 0
}
`
        using let mlcOverride = MetadataModel.Override(MetadataModelMode.Mlc)
        using let sampleResolver = SampleReferences.CreateResolver()
        let tree = SyntaxTree.Parse(SourceText.From(source, "r13f1_join.gs"))
        using let compilation = Compilation(sampleResolver, ownsReferences: false, tree)
        let diags = compilation.GetDiagnostics()
        Assert.Contains(diags, (d Diagnostic) -> d.Message.Contains("may be nil", StringComparison.Ordinal))
    }

    // -------------------------------------------------------------------------
    // 22. Round-14 review regression test (Finding 1)
    // -------------------------------------------------------------------------

    @Fact
    func Round14_Finding1_UnsignedFakeSystemRuntimeDll_DoesNotMatchCoreLibraryException() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let coreExceptionDef = RequireType(coreLib, "System.Exception")
        Assert.Null(coreExceptionDef.ClrType)

        // Build an unsigned fake assembly named "System.Runtime" defining its own `System.Exception`.
        let fakeRuntimeBytes = BuildSimpleClassImage("System.Runtime", "System", "Exception")
        // A collectible context keeps the fake out of the host assemblies that later resolvers in this process see.
        let fakeRuntimeContext = AssemblyLoadContext("FakeSystemRuntime5144", isCollectible: true)
        let fakeRuntimeAsm = fakeRuntimeContext.LoadFromStream(MemoryStream(fakeRuntimeBytes))
        let fakeExceptionClr = fakeRuntimeAsm.GetType("System.Exception", throwOnError: true)!!
        let fakeExceptionLegacy = TypeSymbol.FromClrTypeWithoutNullability(
            fakeExceptionClr,
            NullabilityFreeReason.TypeLiteral
        )

        // Cross-MVID core-library match MUST reject the unsigned fake `System.Runtime.dll` across
        // AreSameImportedRuntimeType, MatchesReflectionType, and catch-reachability IsCaughtBy.
        Assert.False(StatementBinderHandleQueries.AreSameImportedRuntimeType(coreExceptionDef, fakeExceptionLegacy))
        Assert.False(StatementBinderHandleQueries.AreSameImportedRuntimeType(fakeExceptionLegacy, coreExceptionDef))
        Assert.False(StatementBinderHandleQueries.IsCaughtBy(fakeExceptionLegacy, coreExceptionDef))
        Assert.False(StatementBinderHandleQueries.IsCaughtBy(coreExceptionDef, fakeExceptionLegacy))

        // Genuine core-library `System.Exception` MUST still match.
        let realExceptionLegacy = TypeSymbol.FromClrTypeWithoutNullability(
            typeof(Exception),
            NullabilityFreeReason.TypeLiteral
        )
        Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(coreExceptionDef, realExceptionLegacy))
        Assert.True(StatementBinderHandleQueries.IsCaughtBy(coreExceptionDef, realExceptionLegacy))
    }

    // -------------------------------------------------------------------------
    // 23. Round-15 review regression tests (Findings 1–2)
    // -------------------------------------------------------------------------

    @Fact
    func Round15_Finding1_MatchesReflectionType_KeepsMetadataIdentityAuthoritativeAcrossDistinctAssemblies() {
        let asmAPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "DistinctItemA5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        let asmBPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "DistinctItemB5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            let bytesA = BuildSimpleClassImage("DistinctItemA5144", "N5144", "Item")
            let bytesB = BuildSimpleClassImage("DistinctItemB5144", "N5144", "Item")
            File.WriteAllBytes(asmAPath, bytesA)
            File.WriteAllBytes(asmBPath, bytesB)

            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{asmAPath, asmBPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let modA = set.FindModule("DistinctItemA5144")!!
            let modB = set.FindModule("DistinctItemB5144")!!
            let itemADef = RequireType(modA, "N5144.Item")
            let itemBDef = RequireType(modB, "N5144.Item")
            let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
            Assert.Null(itemADef.ClrType)
            Assert.Null(itemBDef.ClrType)

            Assert.True(resolver.TryResolveMetadataType(itemADef, out var itemAClr))
            Assert.True(resolver.TryResolveMetadataType(itemBDef, out var itemBClr))

            // Exact same-assembly match succeeds; cross-assembly same-name match MUST fail authoritatively!
            Assert.True(StatementBinderHandleQueries.MatchesReflectionType(itemADef, itemAClr, resolver))
            Assert.False(StatementBinderHandleQueries.MatchesReflectionType(itemADef, itemBClr, resolver))
            Assert.False(StatementBinderHandleQueries.MatchesReflectionType(itemBDef, itemAClr, resolver))

            // Constructed generic `List<AsmA::N.Item>` vs `List<AsmB::N.Item>` MUST also fail authoritatively!
            let ctx = CompilationImportContext(set)
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](itemADef),
                    out var listOfItemA,
                    ctx
                )
            )
            let listOfItemBClr = typeof(List[object]).GetGenericTypeDefinition().MakeGenericType(itemBClr)
            let listOfItemAClr = typeof(List[object]).GetGenericTypeDefinition().MakeGenericType(itemAClr)
            let listOfItemBLegacy = TypeSymbol.FromClrTypeWithoutNullability(
                listOfItemBClr,
                NullabilityFreeReason.TypeLiteral
            )
            Assert.True(StatementBinderHandleQueries.MatchesReflectionType(listOfItemA, listOfItemAClr, resolver))
            Assert.False(StatementBinderHandleQueries.MatchesReflectionType(listOfItemA, listOfItemBClr, resolver))
            Assert.False(StatementBinderHandleQueries.AreSameImportedRuntimeType(listOfItemA, listOfItemBLegacy))

            // Open generic metadata definition matches its open generic reflection definition.
            Assert.True(
                StatementBinderHandleQueries.MatchesReflectionType(
                    listDef,
                    typeof(List[object]).GetGenericTypeDefinition(),
                    resolver
                )
            )
        } finally {
            if File.Exists(asmAPath) {
                File.Delete(asmAPath)
            }
            if File.Exists(asmBPath) {
                File.Delete(asmBPath)
            }
        }
    }

    @Fact
    func Round15_Finding2_ExtensionDeconstruct_MutableArrayCovarianceConstraint_RejectsStringArrayForObjectNullableArray() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconMutArrCov5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildEnumerableOfNullableObjectArrayConstraintImage("ExtDeconMutArrCov5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
            let stringDef = RequireType(coreLib, "System.String")

            let strArr = set.GetArray(stringDef)
            let nullableStrArr = set.GetArray(NullableTypeSymbol.Get(stringDef))

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](strArr),
                    out var listOfStrArr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](nullableStrArr),
                    out var listOfNullableStrArr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](listOfStrArr),
                    out var badReceiver,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](listOfNullableStrArr),
                    out var goodReceiver,
                    ctx
                )
            )
            Assert.Null(badReceiver.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(xs object) { let (first, count) = xs }", "r15f2.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Negative: T = List<string[]> MUST be rejected for `where T : IEnumerable<object?[]>` because
            // arrays are mutable and `object?[]` allows writing null into the caller's non-null `string[]`.
            let badScope = BoundScope(nil, resolver)
            let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder = GSharpBinder(badScope, function: nil)
            let badStmtBinder = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
            Assert.False(
                badStmtBinder.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("xs", badReceiver)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )

            // Positive: T = List<string?[]> matches `where T : IEnumerable<object?[]>` (bidirectional element nullability agrees).
            let goodScope = BoundScope(nil, resolver)
            let _ = goodScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let goodBinder = GSharpBinder(goodScope, function: nil)
            let goodStmtBinder = cast[StatementBinder](stmtField.GetValue(goodBinder)!!)
            Assert.True(
                goodStmtBinder.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("xs", goodReceiver)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
            Assert.Empty(goodBinder.Diagnostics)
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    // -------------------------------------------------------------------------
    // 24. Round-16 review regression tests (Findings 1–4)
    // -------------------------------------------------------------------------

    @Fact
    func Round16_Finding1_ExtensionDeconstruct_RepeatedTypeParam_PreservesSourceFixedArrayLengthAndSliceIdentity() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconArrLen5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildPairRepeatedExtensionDeconstructImage("ExtDeconArrLen5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let customMod = set.FindModule("ExtDeconArrLen5144")!!
            let ctx = CompilationImportContext(set)

            let pairDef = RequireType(customMod, "N5144.Pair`2")
            let arr3 = ArrayTypeSymbol.Get(TypeSymbol.Int32, 3)
            let arr4 = ArrayTypeSymbol.Get(TypeSymbol.Int32, 4)
            let sliceInt = SliceTypeSymbol.Get(TypeSymbol.Int32)

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    pairDef,
                    ImmutableArray.Create[TypeSymbol](arr3, arr4),
                    out var pairDiffLen,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    pairDef,
                    ImmutableArray.Create[TypeSymbol](arr3, sliceInt),
                    out var pairFixedVsSlice,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    pairDef,
                    ImmutableArray.Create[TypeSymbol](arr3, arr3),
                    out var pairSameLen,
                    ctx
                )
            )
            Assert.Null(pairDiffLen.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(p object) { let (val, count) = p }", "r16f1.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Negative 1: Pair[[3]int32, [4]int32] MUST be rejected (mismatched fixed-array lengths).
            let badScope1 = BoundScope(nil, resolver)
            let _ = badScope1.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder1 = GSharpBinder(badScope1, function: nil)
            let badStmt1 = cast[StatementBinder](stmtField.GetValue(badBinder1)!!)
            Assert.False(
                badStmt1.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("p", pairDiffLen)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )

            // Negative 2: Pair[[3]int32, []int32] MUST be rejected (fixed-array vs slice identity).
            let badScope2 = BoundScope(nil, resolver)
            let _ = badScope2.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder2 = GSharpBinder(badScope2, function: nil)
            let badStmt2 = cast[StatementBinder](stmtField.GetValue(badBinder2)!!)
            Assert.False(
                badStmt2.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("p", pairFixedVsSlice)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )

            // Positive: Pair[[3]int32, [3]int32] MUST succeed with T = [3]int32.
            let goodScope = BoundScope(nil, resolver)
            let _ = goodScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let goodBinder = GSharpBinder(goodScope, function: nil)
            let goodStmt = cast[StatementBinder](stmtField.GetValue(goodBinder)!!)
            Assert.True(
                goodStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("p", pairSameLen)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var goodStmts
                )
            )
            Assert.Empty(goodBinder.Diagnostics)
            let decls = goodStmts.OfType[BoundVariableDeclaration]().ToArray()
            let outArr = Assert.IsType[ArrayTypeSymbol](decls[0].Variable.Type)
            Assert.Equal(3, outArr.Length)
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round16_Finding2_DirectStaticTypeSpoofedIEnumerableInterface_RejectedAsPatternEnumerable() {
        let img = BuildSpoofedNonGenericIEnumerableImage("DirectSpoofIEnum5144")
        let set = BuildImageSetWithCustomImages(img)
        let customMod = set.FindModule("DirectSpoofIEnum5144")!!

        // Passing the spoofed `System.Collections.IEnumerable` interface directly as the collection's static type
        // MUST be rejected even though direct lookup finds its own `GetEnumerator()` with `IsInterfaceFallback == false`.
        let fakeIEnumDef = RequireType(customMod, "System.Collections.IEnumerable")
        Assert.Null(fakeIEnumDef.ClrType)
        Assert.False(
            StatementBinderHandleQueries.TryResolveHandleBackedForRangeShape(fakeIEnumDef, out _, out _, out _)
        )
    }

    @Fact
    func Round16_Finding3_ExtensionDeconstruct_RectangularArrayCovarianceConstraint_AcceptsListOfString2DForIEnumerableOfObject2D() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconRectCov5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildEnumerableOfObject2DArrayConstraintImage("ExtDeconRectCov5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
            let stringDef = RequireType(coreLib, "System.String")
            let intDef = RequireType(coreLib, "System.Int32")

            let str2D = RectangularArrayTypeSymbol.Get(stringDef, 2)
            let nullableStr2D = RectangularArrayTypeSymbol.Get(NullableTypeSymbol.Get(stringDef), 2)
            let int2D = RectangularArrayTypeSymbol.Get(intDef, 2)
            let str3D = RectangularArrayTypeSymbol.Get(stringDef, 3)

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](str2D),
                    out var listStr2D,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](nullableStr2D),
                    out var listNullableStr2D,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](int2D),
                    out var listInt2D,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](str3D),
                    out var listStr3D,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](listStr2D),
                    out var okReceiver,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](listNullableStr2D),
                    out var badNullableReceiver,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](listInt2D),
                    out var badValReceiver,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](listStr3D),
                    out var badRankReceiver,
                    ctx
                )
            )

            let tree = SyntaxTree.Parse(SourceText.From("func Use(xs object) { let (first, count) = xs }", "r16f3.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive: T = List<string[,]> MUST satisfy `where T : IEnumerable<object[,]>`.
            let okScope = BoundScope(nil, resolver)
            let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let okBinder = GSharpBinder(okScope, function: nil)
            let okStmt = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
            Assert.True(
                okStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("xs", okReceiver)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
            Assert.Empty(okBinder.Diagnostics)

            // Negatives: nullable element mismatch, value-type element, and mismatched rank MUST remain rejected.
            for badRec in[]TypeSymbol{badNullableReceiver, badValReceiver, badRankReceiver} {
                let badScope = BoundScope(nil, resolver)
                let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
                let badBinder = GSharpBinder(badScope, function: nil)
                let badStmt = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
                Assert.False(
                    badStmt.TryBindImportedDeconstruct(
                        BoundVariableExpression(nil, ParameterSymbol("xs", badRec)),
                        deconStmt.Identifiers,
                        deconStmt.Location,
                        isReadOnly: true,
                        out _
                    )
                )
            }
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round16_Finding4_ExtensionDeconstruct_CovariantRepeatedInference_IGroupingStringObjectInfersObject() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconIGrouping5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildIGroupingRepeatedExtensionDeconstructImage("ExtDeconIGrouping5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let stringDef = RequireType(coreLib, "System.String")
            let objectDef = RequireType(coreLib, "System.Object")
            let intDef = RequireType(coreLib, "System.Int32")

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](stringDef, objectDef),
                    out var groupStrObj,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](objectDef, stringDef),
                    out var groupObjStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringDef), objectDef),
                    out var groupNullStrObj,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](intDef, objectDef),
                    out var groupIntObj,
                    ctx
                )
            )
            Assert.Null(groupStrObj.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(g object) { let (k, v) = g }", "r16f4.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive 1 & 2: IGrouping<string, object> and IGrouping<object, string> MUST both infer T = object.
            for grp in[]TypeSymbol{groupStrObj, groupObjStr} {
                let okScope = BoundScope(nil, resolver)
                let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
                let okBinder = GSharpBinder(okScope, function: nil)
                let okStmt = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
                Assert.True(
                    okStmt.TryBindImportedDeconstruct(
                        BoundVariableExpression(nil, ParameterSymbol("g", grp)),
                        deconStmt.Identifiers,
                        deconStmt.Location,
                        isReadOnly: true,
                        out var okStmts
                    )
                )
                Assert.Empty(okBinder.Diagnostics)
                let decls = okStmts.OfType[BoundVariableDeclaration]().ToArray()
                Assert.Equal(2, decls.Length)
                Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(objectDef, decls[0].Variable.Type))
                Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(objectDef, decls[1].Variable.Type))
                Assert.Equal(ReferenceNullabilityKind.NotNull, decls[0].Variable.Type.ReferenceNullability)
            }

            // Positive 3: IGrouping<string?, object> MUST infer T = object? (no null leak).
            let nullScope = BoundScope(nil, resolver)
            let _ = nullScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let nullBinder = GSharpBinder(nullScope, function: nil)
            let nullStmt = cast[StatementBinder](stmtField.GetValue(nullBinder)!!)
            Assert.True(
                nullStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", groupNullStrObj)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var nullStmts
                )
            )
            Assert.Empty(nullBinder.Diagnostics)
            let nullDecls = nullStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(ReferenceNullabilityKind.Nullable, nullDecls[0].Variable.Type.ReferenceNullability)

            // Negative: IGrouping<int32, object> MUST be rejected (value type is not covariantly compatible with object).
            let badScope = BoundScope(nil, resolver)
            let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder = GSharpBinder(badScope, function: nil)
            let badStmt = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
            Assert.False(
                badStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", groupIntObj)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    // -------------------------------------------------------------------------
    // 25. Round-17 review regression tests (Findings 1–3)
    // -------------------------------------------------------------------------

    @Fact
    func Round17_Finding1_ExtensionDeconstruct_MixedContravariantAndExactBounds_IGroupingActionObjectListStringInfersString() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconMixedVar5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildMixedVarianceIGroupingExtensionDeconstructImage("ExtDeconMixedVar5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let actionDef = RequireType(coreLib, "System.Action`1")
            let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
            let stringDef = RequireType(coreLib, "System.String")
            let objectDef = RequireType(coreLib, "System.Object")

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    actionDef,
                    ImmutableArray.Create[TypeSymbol](objectDef),
                    out var actionObj,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    actionDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var actionStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var listStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](objectDef),
                    out var listObj,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringDef)),
                    out var listNullableStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](actionObj, listStr),
                    out var okGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](actionStr, listObj),
                    out var badDirGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](actionObj, listNullableStr),
                    out var badNullGroup,
                    ctx
                )
            )
            Assert.Null(okGroup.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(g object) { let (first, count) = g }", "r17f1.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive: IGrouping<Action<object>, List<string>> MUST infer T = string (upper bound `object`, exact `string`).
            let okScope = BoundScope(nil, resolver)
            let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let okBinder = GSharpBinder(okScope, function: nil)
            let okStmt = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
            Assert.True(
                okStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", okGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var okStmts
                )
            )
            Assert.Empty(okBinder.Diagnostics)
            let decls = okStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, decls.Length)
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(stringDef, decls[0].Variable.Type))
            Assert.Equal(ReferenceNullabilityKind.NotNull, decls[0].Variable.Type.ReferenceNullability)

            // Negatives: reversed direction (`Action<string>` vs `List<object>`) and nullable mismatch (`Action<object>` vs `List<string?>`) MUST be rejected.
            for badGrp in[]TypeSymbol{badDirGroup, badNullGroup} {
                let badScope = BoundScope(nil, resolver)
                let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
                let badBinder = GSharpBinder(badScope, function: nil)
                let badStmt = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
                Assert.False(
                    badStmt.TryBindImportedDeconstruct(
                        BoundVariableExpression(nil, ParameterSymbol("g", badGrp)),
                        deconStmt.Identifiers,
                        deconStmt.Location,
                        isReadOnly: true,
                        out _
                    )
                )
            }
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round17_Finding2_ExtensionDeconstruct_CovariantRepeatedInference_BuiltInStringAndObjectSymbolsUseReceiverImageSet() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconBuiltInIGrp5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildIGroupingRepeatedExtensionDeconstructImage("ExtDeconBuiltInIGrp5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            // Built-in TypeSymbol.String and TypeSymbol.Object do NOT own a ReferenceImageSet;
            // reconciliation MUST thread the receiver's ReferenceImageSet.
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Object),
                    out var builtInGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(TypeSymbol.String), TypeSymbol.Object),
                    out var builtInNullGroup,
                    ctx
                )
            )
            Assert.Null(builtInGroup.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(g object) { let (k, v) = g }", "r17f2.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            let okScope = BoundScope(nil, resolver)
            let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let okBinder = GSharpBinder(okScope, function: nil)
            let okStmt = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
            Assert.True(
                okStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", builtInGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var okStmts
                )
            )
            Assert.Empty(okBinder.Diagnostics)
            let okDecls = okStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, okDecls.Length)
            Assert.True(
                StatementBinderHandleQueries.AreSameImportedRuntimeType(TypeSymbol.Object, okDecls[0].Variable.Type)
            )
            Assert.Equal(ReferenceNullabilityKind.NotNull, okDecls[0].Variable.Type.ReferenceNullability)

            let nullScope = BoundScope(nil, resolver)
            let _ = nullScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let nullBinder = GSharpBinder(nullScope, function: nil)
            let nullStmt = cast[StatementBinder](stmtField.GetValue(nullBinder)!!)
            Assert.True(
                nullStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", builtInNullGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var nullStmts
                )
            )
            Assert.Empty(nullBinder.Diagnostics)
            let nullDecls = nullStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(ReferenceNullabilityKind.Nullable, nullDecls[0].Variable.Type.ReferenceNullability)
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round17_Finding3_TryGetMetadataMemberShape_HandleBackedDelegateInvokeMethodsClassifyAsCallableValue() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let ctx = CompilationImportContext(set)

        let actionDef = RequireType(coreLib, "System.Action")
        let func1Def = RequireType(coreLib, "System.Func`1")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                func1Def,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var funcOfInt,
                ctx
            )
        )
        Assert.Null(actionDef.ClrType)
        Assert.Null(funcOfInt.ClrType)

        // Delegate Invoke / BeginInvoke / DynamicInvoke MUST classify as callable value (`2`), matching ClrTypeShapeCore.
        Assert.True(StatementBinderHandleQueries.TryGetMetadataMemberShape(actionDef, "Invoke", out var invokeShape))
        Assert.Equal(2, invokeShape)
        Assert.True(
            StatementBinderHandleQueries.TryGetMetadataMemberShape(actionDef, "BeginInvoke", out var beginShape)
        )
        Assert.Equal(2, beginShape)
        Assert.True(
            StatementBinderHandleQueries.TryGetMetadataMemberShape(actionDef, "DynamicInvoke", out var dynShape)
        )
        Assert.Equal(2, dynShape)
        Assert.True(
            StatementBinderHandleQueries.TryGetMetadataMemberShape(funcOfInt, "Invoke", out var funcInvokeShape)
        )
        Assert.Equal(2, funcInvokeShape)

        // Ordinary non-invocation delegate methods still classify as method (`1`).
        Assert.True(
            StatementBinderHandleQueries.TryGetMetadataMemberShape(actionDef, "GetInvocationList", out var listShape)
        )
        Assert.Equal(1, listShape)
    }

    // -------------------------------------------------------------------------
    // 26. PR #6510 Review Round 18 regressions (ADR-0154 witnesses)
    // -------------------------------------------------------------------------

    @Fact
    func Round18_Finding1_ContractCheck_RejectsFunctionTypeNullabilityMismatchInInvariantList() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let ctx = CompilationImportContext(set)

        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let func2Def = RequireType(coreLib, "System.Func`2")
        let action1Def = RequireType(coreLib, "System.Action`1")
        let stringDef = RequireType(coreLib, "System.String")

        let fnNonNullToInt = FunctionTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
            TypeSymbol.Int32
        )
        let fnNonNullToVoid = FunctionTypeSymbol.Get(
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
            TypeSymbol.Void
        )

        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](fnNonNullToInt),
                out var listFnNonNull,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                func2Def,
                ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringDef), TypeSymbol.Int32),
                out var funcNullableStrToInt,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                func2Def,
                ImmutableArray.Create[TypeSymbol](stringDef, TypeSymbol.Int32),
                out var funcNonNullStrToInt,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](funcNullableStrToInt),
                out var listFuncNullable,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](funcNonNullStrToInt),
                out var listFuncNonNull,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](fnNonNullToVoid),
                out var listFnVoid,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                action1Def,
                ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringDef)),
                out var actionNullableStr,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                action1Def,
                ImmutableArray.Create[TypeSymbol](stringDef),
                out var actionNonNullStr,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](actionNullableStr),
                out var listActionNullable,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](actionNonNullStr),
                out var listActionNonNull,
                ctx
            )
        )
        Assert.Null(listFnNonNull.ClrType)

        // Invariant `List[(string) -> int32]` MUST reject `List[Func[string?, int32]]` and accept `List[Func[string, int32]]`.
        Assert.False(
            StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                listFnNonNull,
                listFuncNullable,
                out _
            )
        )
        Assert.True(
            StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                listFnNonNull,
                listFuncNonNull,
                out _
            )
        )
        // Same for void-returning function types (`(string) -> void` vs `Action[string?]` / `Action[string]`).
        Assert.False(
            StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                listFnVoid,
                listActionNullable,
                out _
            )
        )
        Assert.True(
            StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                listFnVoid,
                listActionNonNull,
                out _
            )
        )
    }

    @Fact
    func Round18_Finding2_ExtensionDeconstruct_CovariantArrayElements_InferReferenceElementTypeAndKeepValueElementsExact() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconArrayIGrp5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildIGroupingArrayExtensionDeconstructImage("ExtDeconArrayIGrp5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let stringDef = RequireType(coreLib, "System.String")
            let objectDef = RequireType(coreLib, "System.Object")
            let strArr = MetadataArrayTypeSymbol(stringDef, isVector: true)
            let objArr = MetadataArrayTypeSymbol(objectDef, isVector: true)
            let intArr = MetadataArrayTypeSymbol(TypeSymbol.Int32, isVector: true)

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](strArr, objArr),
                    out var refArrGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](intArr, objArr),
                    out var valArrGroup,
                    ctx
                )
            )
            Assert.Null(refArrGroup.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(g object) { let (v, c) = g }", "r18f2.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive: IGrouping<string[], object[]> MUST infer T = object for `Deconstruct<T>(this IGrouping<T[], T[]>, out T, out int)`.
            let okScope = BoundScope(nil, resolver)
            let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let okBinder = GSharpBinder(okScope, function: nil)
            let okStmt = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
            Assert.True(
                okStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", refArrGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var okStmts
                )
            )
            Assert.Empty(okBinder.Diagnostics)
            let decls = okStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, decls.Length)
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(objectDef, decls[0].Variable.Type))
            Assert.Equal(ReferenceNullabilityKind.NotNull, decls[0].Variable.Type.ReferenceNullability)

            // Negative: IGrouping<int[], object[]> MUST remain rejected (value-type array element inference is exact).
            let badScope = BoundScope(nil, resolver)
            let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder = GSharpBinder(badScope, function: nil)
            let badStmt = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
            Assert.False(
                badStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", valArrGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round18_Finding3_ExtensionDeconstruct_CovariantRepeatedInference_RuntimeEqualWithDifferentInnerNullability() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconCovNullIGrp5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildIGroupingRepeatedExtensionDeconstructImage("ExtDeconCovNullIGrp5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
            let stringDef = RequireType(coreLib, "System.String")

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var ienumStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringDef)),
                    out var ienumNullStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var listStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringDef)),
                    out var listNullStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](ienumStr, ienumNullStr),
                    out var covGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](listStr, listNullStr),
                    out var invGroup,
                    ctx
                )
            )
            Assert.Null(covGroup.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(g object) { let (k, v) = g }", "r18f3.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive: IGrouping<IEnumerable<string>, IEnumerable<string?>> MUST infer T = IEnumerable<string?> via covariance.
            let okScope = BoundScope(nil, resolver)
            let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let okBinder = GSharpBinder(okScope, function: nil)
            let okStmt = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
            Assert.True(
                okStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", covGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var okStmts
                )
            )
            Assert.Empty(okBinder.Diagnostics)
            let decls = okStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, decls.Length)
            let inferredArgs = ConversionMetadataHelpers.GetElementPositions(decls[0].Variable.Type)
            Assert.Equal(1, inferredArgs.Length)
            Assert.Equal(ReferenceNullabilityKind.Nullable, inferredArgs[0].ReferenceNullability)

            // Negative: invariant List<string> vs List<string?> MUST remain rejected.
            let badScope = BoundScope(nil, resolver)
            let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder = GSharpBinder(badScope, function: nil)
            let badStmt = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
            Assert.False(
                badStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", invGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round18_Finding4_ExtensionDeconstruct_ProjectsNestedTupleAndFunctionAliasesToMetadataShape() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconAliasProj5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(
                extLibPath,
                BuildEnumerableTupleAndFuncExtensionDeconstructImage("ExtDeconAliasProj5144")
            )
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            let sourceItem = MakeSourceStruct("TupleSourceItem5144")

            let pairBuiltIn = TupleTypeSymbol.Get(
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String)
            )
            let pairSource = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, sourceItem))
            let fnAlias = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.String), TypeSymbol.Int32)

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](pairBuiltIn),
                    out var ienumPairBuiltIn,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](pairSource),
                    out var ienumPairSource,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](fnAlias),
                    out var ienumFn,
                    ctx
                )
            )
            Assert.Null(ienumPairBuiltIn.ClrType)
            Assert.Null(ienumPairSource.ClrType)
            Assert.Null(ienumFn.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(xs object) { let (a, b) = xs }", "r18f4.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // 1. IEnumerable[(int32, string)] matches `Deconstruct<T, U>(this IEnumerable<ValueTuple<T, U>>, out T, out U)`.
            let s1 = BoundScope(nil, resolver)
            let _ = s1.TryImport(ImportSymbol("N5144Tuple", "N5144Tuple", declaration: nil))
            let b1 = GSharpBinder(s1, function: nil)
            let sb1 = cast[StatementBinder](stmtField.GetValue(b1)!!)
            Assert.True(
                sb1.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("xs", ienumPairBuiltIn)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var stmts1
                )
            )
            Assert.Empty(b1.Diagnostics)
            let d1 = stmts1.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, d1.Length)
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(TypeSymbol.Int32, d1[0].Variable.Type))
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(TypeSymbol.String, d1[1].Variable.Type))

            // 2. IEnumerable[(int32, SourceItem)] preserves symbolic source argument `SourceItem`.
            let s2 = BoundScope(nil, resolver)
            let _ = s2.TryImport(ImportSymbol("N5144Tuple", "N5144Tuple", declaration: nil))
            let b2 = GSharpBinder(s2, function: nil)
            let sb2 = cast[StatementBinder](stmtField.GetValue(b2)!!)
            Assert.True(
                sb2.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("xs", ienumPairSource)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var stmts2
                )
            )
            Assert.Empty(b2.Diagnostics)
            let d2 = stmts2.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, d2.Length)
            Assert.True(object.ReferenceEquals(sourceItem, d2[1].Variable.Type))

            // 3. IEnumerable[(string) -> int32] matches `Deconstruct<T, R>(this IEnumerable<Func<T, R>>, out T, out R)`.
            let s3 = BoundScope(nil, resolver)
            let _ = s3.TryImport(ImportSymbol("N5144Func", "N5144Func", declaration: nil))
            let b3 = GSharpBinder(s3, function: nil)
            let sb3 = cast[StatementBinder](stmtField.GetValue(b3)!!)
            Assert.True(
                sb3.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("xs", ienumFn)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var stmts3
                )
            )
            Assert.Empty(b3.Diagnostics)
            let d3 = stmts3.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, d3.Length)
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(TypeSymbol.String, d3[0].Variable.Type))
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(TypeSymbol.Int32, d3[1].Variable.Type))
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round18_Finding5_TryGetMetadataMemberType_PreservesAnnotatedGenericBaseTypeArguments() {
        let set = BuildImageSetWithCustomImages(BuildDerivedFromNullableGenericBaseImage("DerivedNullableBase5144"))
        let mod = set.FindModule("DerivedNullableBase5144")!!
        let derivedDef = RequireType(mod, "N5144.Derived")
        let stringDef = RequireType(set.FindModule("System.Private.CoreLib")!!, "System.String")

        Assert.Null(derivedDef.ClrType)
        // Inherited field `T Value` on `Derived : Base<string?>` MUST resolve as `string?` (not non-null `string`).
        Assert.True(StatementBinderHandleQueries.TryGetMetadataMemberType(derivedDef, "Value", out var fieldType))
        Assert.NotNull(fieldType)
        Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(stringDef, fieldType))
        Assert.Equal(ReferenceNullabilityKind.Nullable, fieldType.ReferenceNullability)

        // Inherited property `T Prop { get; }` on `Derived : Base<string?>` MUST likewise preserve `string?`.
        Assert.True(StatementBinderHandleQueries.TryGetMetadataMemberType(derivedDef, "Prop", out var propType))
        Assert.NotNull(propType)
        Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(stringDef, propType))
        Assert.Equal(ReferenceNullabilityKind.Nullable, propType.ReferenceNullability)
    }

    // -------------------------------------------------------------------------
    // 27. PR #6510 Review Round 19 regressions (ADR-0154 witnesses)
    // -------------------------------------------------------------------------

    @Fact
    func Round19_Finding1_ExtensionDeconstruct_CovariantFunctionAliasesAndMixedMetadataFuncBounds() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconFnVarIGrp5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildIGroupingRepeatedExtensionDeconstructImage("ExtDeconFnVarIGrp5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let func1Def = RequireType(coreLib, "System.Func`1")
            let stringDef = RequireType(coreLib, "System.String")
            let objectDef = RequireType(coreLib, "System.Object")

            let fnToStr = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, TypeSymbol.String)
            let fnToObj = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, TypeSymbol.Object)
            let fnToNullStr = FunctionTypeSymbol.Get(
                ImmutableArray[TypeSymbol].Empty,
                NullableTypeSymbol.Get(TypeSymbol.String)
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    func1Def,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var mdFuncStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    func1Def,
                    ImmutableArray.Create[TypeSymbol](objectDef),
                    out var mdFuncObj,
                    ctx
                )
            )

            // 1. Both function aliases: IGrouping[() -> string, () -> object] -> T = () -> object
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](fnToStr, fnToObj),
                    out var aliasPairGroup,
                    ctx
                )
            )
            // 2. Mixed alias + metadata Func: IGrouping[() -> string, Func[object]] -> T = Func[object]
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](fnToStr, mdFuncObj),
                    out var mixedAliasMdGroup,
                    ctx
                )
            )
            // 3. Reversed mixed metadata Func + alias: IGrouping[Func[string], () -> object] -> T = () -> object
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](mdFuncStr, fnToObj),
                    out var mixedMdAliasGroup,
                    ctx
                )
            )
            // 4. Negative nested nullability: IGrouping[() -> string?, () -> object] MUST be rejected.
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](fnToNullStr, fnToObj),
                    out var badNullFnGroup,
                    ctx
                )
            )
            Assert.Null(aliasPairGroup.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(g object) { let (k, v) = g }", "r19f1.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            for okGroup in[]TypeSymbol{aliasPairGroup, mixedAliasMdGroup, mixedMdAliasGroup} {
                let okScope = BoundScope(nil, resolver)
                let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
                let binder = GSharpBinder(okScope, function: nil)
                let stmtBinder = cast[StatementBinder](stmtField.GetValue(binder)!!)
                Assert.True(
                    stmtBinder.TryBindImportedDeconstruct(
                        BoundVariableExpression(nil, ParameterSymbol("g", okGroup)),
                        deconStmt.Identifiers,
                        deconStmt.Location,
                        isReadOnly: true,
                        out var stmts
                    )
                )
                Assert.Empty(binder.Diagnostics)
                let decls = stmts.OfType[BoundVariableDeclaration]().ToArray()
                Assert.Equal(2, decls.Length)
                Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(mdFuncObj, decls[0].Variable.Type))
                Assert.Equal(ReferenceNullabilityKind.NotNull, decls[0].Variable.Type.ReferenceNullability)
            }

            let badScope = BoundScope(nil, resolver)
            let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder = GSharpBinder(badScope, function: nil)
            let badStmt = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
            Assert.False(
                badStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", badNullFnGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round19_Finding2_ExtensionDeconstruct_NestedBuiltInStringResolvesIEnumerableOfChar() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconNestedIEnum5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildNestedIEnumerableExtensionDeconstructImage("ExtDeconNestedIEnum5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            // Built-in TypeSymbol.String (not MetadataTypeSymbol) MUST resolve via receiverImageSet to System.String
            // so its implemented IEnumerable<char> interface matches `IEnumerable<IEnumerable<T>>` with T = char.
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                    out var ienumOfString,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                    out var ienumOfInt,
                    ctx
                )
            )
            Assert.Null(ienumOfString.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(xs object) { let (ch, n) = xs }", "r19f2.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            let okScope = BoundScope(nil, resolver)
            let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let okBinder = GSharpBinder(okScope, function: nil)
            let okStmt = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
            Assert.True(
                okStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("xs", ienumOfString)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var okStmts
                )
            )
            Assert.Empty(okBinder.Diagnostics)
            let decls = okStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, decls.Length)
            Assert.True(
                StatementBinderHandleQueries.AreSameImportedRuntimeType(TypeSymbol.Char, decls[0].Variable.Type)
            )

            // Negative: IEnumerable[int32] does not implement IEnumerable<IEnumerable<T>>.
            let badScope = BoundScope(nil, resolver)
            let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder = GSharpBinder(badScope, function: nil)
            let badStmt = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
            Assert.False(
                badStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("xs", ienumOfInt)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    // -------------------------------------------------------------------------
    // 28. PR #6510 Review Round 20 regressions (ADR-0154 witnesses)
    // -------------------------------------------------------------------------

    @Fact
    func Round20_Finding1_ExtensionDeconstruct_ConcreteLeafAppliesDirectionalVarianceAndKeepsInvariantExact() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconConcLeaf5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildConcreteLeafVarianceExtensionDeconstructImage("ExtDeconConcLeaf5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let dictDef = RequireType(coreLib, "System.Collections.Generic.Dictionary`2")
            let stringDef = RequireType(coreLib, "System.String")

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](stringDef, stringDef),
                    out var covGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](stringDef, TypeSymbol.Int32),
                    out var valGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    dictDef,
                    ImmutableArray.Create[TypeSymbol](stringDef, stringDef),
                    out var invDict,
                    ctx
                )
            )
            Assert.Null(covGroup.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(x object) { let (k, c) = x }", "r20f1.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive: IGrouping<string, string> matches `Deconstruct<T>(this IGrouping<T, object>, out T, out int)` covariantly.
            let okScope = BoundScope(nil, resolver)
            let _ = okScope.TryImport(ImportSymbol("N5144Cov", "N5144Cov", declaration: nil))
            let okBinder = GSharpBinder(okScope, function: nil)
            let okStmt = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
            Assert.True(
                okStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("x", covGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var okStmts
                )
            )
            Assert.Empty(okBinder.Diagnostics)
            let decls = okStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, decls.Length)
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(stringDef, decls[0].Variable.Type))

            // Negative 1: value-type `int32` cannot match covariant concrete leaf `object`.
            let badValScope = BoundScope(nil, resolver)
            let _ = badValScope.TryImport(ImportSymbol("N5144Cov", "N5144Cov", declaration: nil))
            let badValBinder = GSharpBinder(badValScope, function: nil)
            let badValStmt = cast[StatementBinder](stmtField.GetValue(badValBinder)!!)
            Assert.False(
                badValStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("x", valGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )

            // Negative 2: invariant `Dictionary<string, string>` MUST NOT match `Dictionary<T, object>`.
            let badInvScope = BoundScope(nil, resolver)
            let _ = badInvScope.TryImport(ImportSymbol("N5144Inv", "N5144Inv", declaration: nil))
            let badInvBinder = GSharpBinder(badInvScope, function: nil)
            let badInvStmt = cast[StatementBinder](stmtField.GetValue(badInvBinder)!!)
            Assert.False(
                badInvStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("x", invDict)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round20_Finding2_ExtensionDeconstruct_CandidateSearchIncludesUpperBounds() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconUpperCand5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildUpperBoundCandidateExtensionDeconstructImage("ExtDeconUpperCand5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let actionDef = RequireType(coreLib, "System.Action`1")
            let stringDef = RequireType(coreLib, "System.String")
            let sbDef = RequireType(coreLib, "System.Text.StringBuilder")
            let objectDef = RequireType(coreLib, "System.Object")

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    actionDef,
                    ImmutableArray.Create[TypeSymbol](objectDef),
                    out var actionObj,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](stringDef, sbDef),
                    out var innerOk,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringDef), sbDef),
                    out var innerNull,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](actionObj, innerOk),
                    out var okSource,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](actionObj, innerNull),
                    out var badNullSource,
                    ctx
                )
            )
            Assert.Null(okSource.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(s object) { let (v, c) = s }", "r20f2.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive: IGrouping<Action<object>, IGrouping<string, StringBuilder>> MUST infer T = object from upper bound.
            let okScope = BoundScope(nil, resolver)
            let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let okBinder = GSharpBinder(okScope, function: nil)
            let okStmt = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
            Assert.True(
                okStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("s", okSource)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var okStmts
                )
            )
            Assert.Empty(okBinder.Diagnostics)
            let decls = okStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, decls.Length)
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(objectDef, decls[0].Variable.Type))
            Assert.Equal(ReferenceNullabilityKind.NotNull, decls[0].Variable.Type.ReferenceNullability)

            // Negative: nullable lower bound `string?` violates non-null upper bound `Action<object>`.
            let badScope = BoundScope(nil, resolver)
            let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder = GSharpBinder(badScope, function: nil)
            let badStmt = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
            Assert.False(
                badStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("s", badNullSource)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round20_Finding3_TryGetMetadataMemberType_SkipsInheritedPrivateMembersAndRetainsDirectPrivates() {
        let set = BuildImageSetWithCustomImages(BuildThreeLevelPrivateShadowingImage("PrivShadow5144"))
        let mod = set.FindModule("PrivShadow5144")!!
        let itemDef = RequireType(mod, "N5144.Item")
        let bDef = RequireType(mod, "N5144.B")
        let cDef = RequireType(mod, "N5144.C")

        Assert.Null(cDef.ClrType)
        // On C : B : A, B's private `int Value`/`int Prop` are NOT inherited -> MUST resolve A's public `Item`.
        Assert.True(StatementBinderHandleQueries.TryGetMetadataMemberType(cDef, "Value", out var cFieldType))
        Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(itemDef, cFieldType))
        Assert.True(StatementBinderHandleQueries.TryGetMetadataMemberType(cDef, "Prop", out var cPropType))
        Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(itemDef, cPropType))

        // On B itself, B's direct private `int Value`/`int Prop` MUST still be visible (matching reflection fallback).
        Assert.True(StatementBinderHandleQueries.TryGetMetadataMemberType(bDef, "Value", out var bFieldType))
        Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(TypeSymbol.Int32, bFieldType))
        Assert.True(StatementBinderHandleQueries.TryGetMetadataMemberType(bDef, "Prop", out var bPropType))
        Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(TypeSymbol.Int32, bPropType))
    }

    // -------------------------------------------------------------------------
    // 29. PR #6510 Review Round 21 regressions (ADR-0154 witnesses)
    // -------------------------------------------------------------------------

    @Fact
    func Round21_Finding1_ExtensionDeconstruct_ArrayPlatformToNullableWideningPreservesMutableRejection() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconArrPlatWiden5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildIGroupingRepeatedExtensionDeconstructImage("ExtDeconArrPlatWiden5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let stringDef = RequireType(coreLib, "System.String")
            let platStrArr = MetadataArrayTypeSymbol(PlatformTypeSymbol.Get(stringDef), isVector: true)
            let nullStrArr = MetadataArrayTypeSymbol(NullableTypeSymbol.Get(stringDef), isVector: true)
            let nonNullStrArr = MetadataArrayTypeSymbol(stringDef, isVector: true)

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](platStrArr, nullStrArr),
                    out var okWidenGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](nonNullStrArr, nullStrArr),
                    out var badMutableGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](platStrArr, nonNullStrArr),
                    out var badPlatToNonNullGroup,
                    ctx
                )
            )
            Assert.Null(okWidenGroup.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(g object) { let (k, v) = g }", "r21f1.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive: IGrouping<string![], string?[]> widens platform element to nullable element (T = string?[]).
            let okScope = BoundScope(nil, resolver)
            let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let okBinder = GSharpBinder(okScope, function: nil)
            let okStmt = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
            Assert.True(
                okStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", okWidenGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var okStmts
                )
            )
            Assert.Empty(okBinder.Diagnostics)
            let decls = okStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, decls.Length)
            let elemPositions = ConversionMetadataHelpers.GetElementPositions(decls[0].Variable.Type)
            Assert.Equal(1, elemPositions.Length)
            Assert.Equal(ReferenceNullabilityKind.Nullable, elemPositions[0].ReferenceNullability)

            // Negatives: ordinary mutable mismatch (`string[]` vs `string?[]`) and illegal `string![] -> string[]` MUST stay rejected.
            for badGrp in[]TypeSymbol{badMutableGroup, badPlatToNonNullGroup} {
                let badScope = BoundScope(nil, resolver)
                let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
                let badBinder = GSharpBinder(badScope, function: nil)
                let badStmt = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
                Assert.False(
                    badStmt.TryBindImportedDeconstruct(
                        BoundVariableExpression(nil, ParameterSymbol("g", badGrp)),
                        deconStmt.Identifiers,
                        deconStmt.Location,
                        isReadOnly: true,
                        out _
                    )
                )
            }
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round21_Finding2_ExtensionDeconstruct_ClosedGenericAndArrayPatternsFallThroughToDirectionalVariance() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconClosedPat5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildClosedGenericAndArrayPatternDeconstructImage("ExtDeconClosedPat5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let actionDef = RequireType(coreLib, "System.Action`1")
            let objectDef = RequireType(coreLib, "System.Object")
            let stringDef = RequireType(coreLib, "System.String")

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    actionDef,
                    ImmutableArray.Create[TypeSymbol](objectDef),
                    out var actionObj,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    actionDef,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                    out var actionInt,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    actionDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var actionStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, actionObj),
                    out var okGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, actionInt),
                    out var badIntGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, actionStr),
                    out var badStrGroup,
                    ctx
                )
            )
            Assert.Null(okGroup.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(g object) { let (k, c) = g }", "r21f2.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive 1 (closed generic pattern): IGrouping<int, Action<object>> matches `IGrouping<T, Action<IEnumerable<string>>>` with T = int.
            let s1 = BoundScope(nil, resolver)
            let _ = s1.TryImport(ImportSymbol("N5144Gen", "N5144Gen", declaration: nil))
            let b1 = GSharpBinder(s1, function: nil)
            let sb1 = cast[StatementBinder](stmtField.GetValue(b1)!!)
            Assert.True(
                sb1.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", okGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var stmts1
                )
            )
            Assert.Empty(b1.Diagnostics)
            let d1 = stmts1.OfType[BoundVariableDeclaration]().ToArray()
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(TypeSymbol.Int32, d1[0].Variable.Type))

            // Positive 2 (closed array pattern): IGrouping<int, Action<object>> matches `IGrouping<T, Action<string[]>>` with T = int.
            let s2 = BoundScope(nil, resolver)
            let _ = s2.TryImport(ImportSymbol("N5144Arr", "N5144Arr", declaration: nil))
            let b2 = GSharpBinder(s2, function: nil)
            let sb2 = cast[StatementBinder](stmtField.GetValue(b2)!!)
            Assert.True(
                sb2.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", okGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var stmts2
                )
            )
            Assert.Empty(b2.Diagnostics)
            let d2 = stmts2.OfType[BoundVariableDeclaration]().ToArray()
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(TypeSymbol.Int32, d2[0].Variable.Type))

            // Negative 1: Action<int> cannot contravariantly accept IEnumerable<string>.
            let s3 = BoundScope(nil, resolver)
            let _ = s3.TryImport(ImportSymbol("N5144Gen", "N5144Gen", declaration: nil))
            let b3 = GSharpBinder(s3, function: nil)
            let sb3 = cast[StatementBinder](stmtField.GetValue(b3)!!)
            Assert.False(
                sb3.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", badIntGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )

            // Negative 2: Action<string> cannot contravariantly accept string[].
            let s4 = BoundScope(nil, resolver)
            let _ = s4.TryImport(ImportSymbol("N5144Arr", "N5144Arr", declaration: nil))
            let b4 = GSharpBinder(s4, function: nil)
            let sb4 = cast[StatementBinder](stmtField.GetValue(b4)!!)
            Assert.False(
                sb4.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", badStrGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round21_Finding3_ExtensionDeconstruct_PrefersConstraintSatisfyingCandidateBeforeWidening() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconConstrainedMixed5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildConstrainedMixedBoundsDeconstructImage("ExtDeconConstrainedMixed5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let actionDef = RequireType(coreLib, "System.Action`1")
            let objectDef = RequireType(coreLib, "System.Object")
            let stringDef = RequireType(coreLib, "System.String")
            let memStreamDef = RequireType(coreLib, "System.IO.MemoryStream")

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    actionDef,
                    ImmutableArray.Create[TypeSymbol](objectDef),
                    out var actionObj,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](actionObj, memStreamDef),
                    out var okGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](actionObj, stringDef),
                    out var badGroup,
                    ctx
                )
            )
            Assert.Null(okGroup.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(g object) { let (first, count) = g }", "r21f3.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive: `IGrouping<Action<object>, MemoryStream>` with `where T : IDisposable` MUST fix `T = MemoryStream` (not widen to `object`).
            let okScope = BoundScope(nil, resolver)
            let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let okBinder = GSharpBinder(okScope, function: nil)
            let okStmt = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
            Assert.True(
                okStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", okGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var okStmts
                )
            )
            Assert.Empty(okBinder.Diagnostics)
            let decls = okStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, decls.Length)
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(memStreamDef, decls[0].Variable.Type))

            // Negative: neither `string` nor `object` satisfies `where T : IDisposable`.
            let badScope = BoundScope(nil, resolver)
            let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder = GSharpBinder(badScope, function: nil)
            let badStmt = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
            Assert.False(
                badStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", badGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    // -------------------------------------------------------------------------
    // 30. PR #6510 Review Round 22 regressions (ADR-0154 witnesses)
    // -------------------------------------------------------------------------

    @Fact
    func Round22_Finding1_LoopAnalysis_ConstructedMetadataReceiverPreservesSymbolicElementTypeForIndexerSteps() {
        using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.Default()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let ctx = CompilationImportContext(set)

        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let holder = MakeSourceClass("Holder5144")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](holder),
                out var listOfHolder,
                ctx
            )
        )
        Assert.Null(listOfHolder.ClrType)

        // Direct witness on StatementBinder.AddStepTypes: stepping `[0]` (Element) on handle-backed
        // `List[Holder]` MUST yield symbolic `Holder` rather than erased `System.Object`.
        let scopeObj = BoundScope(nil, resolver)
        let binder = GSharpBinder(scopeObj, function: nil)
        let stmtField = typeof(GSharpBinder).GetField("statements", BindingFlags.Instance | BindingFlags.NonPublic)!!
        let stmtBinder = cast[StatementBinder](stmtField.GetValue(binder)!!)
        let recvTypeClass = typeof(StatementBinder).GetNestedType("ReceiverType", BindingFlags.NonPublic)!!
        let recvCtor = recvTypeClass.GetConstructors(
            BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic
        )[0]
        let recvVal = recvCtor.Invoke([]object? {listOfHolder, nil})
        let elemStep = RegionReceiverStep(RegionReceiverStepKind.Element, nil)
        let listType = typeof(List[_]).MakeGenericType(recvTypeClass)
        let nextList = Activator.CreateInstance(listType)!!
        let addStepMethod = typeof(StatementBinder).GetMethod(
            "AddStepTypes",
            BindingFlags.Instance | BindingFlags.NonPublic
        )!!
        let _ = addStepMethod.Invoke(stmtBinder, []object? {recvVal, elemStep, nextList})
        let countProp = listType.GetProperty("Count")!!
        let indexerProp = listType.GetProperty("Item")!!
        let count = cast[int32](countProp.GetValue(nextList)!!)
        Assert.True(count > 0)
        let symProp = recvTypeClass.GetProperty("Symbol")!!
        var sawHolder = false
        for var i = 0; i < count; i++ {
            let entry = indexerProp.GetValue(nextList, []object? {i})!!
            let sym = cast[TypeSymbol?](symProp.GetValue(entry))
            if object.ReferenceEquals(sym, holder) {
                sawHolder = true
            }
        }
        Assert.True(sawHolder, "Expected AddStepTypes on List[Holder] Element step to preserve symbolic Holder.")

        // End-to-end Handles-mode compilation witness: `h.Items[0].Do()` inside a loop preserves narrowing on `ref flag string?`.
        let source = `
package Test5144
import System.Collections.Generic

class Item {
    public func Do() { }
}

class Holder {
    public var Items List[Item] = List[Item]()
}

func Run(h Holder, xs []int32, ref flag string?) int32 {
    if flag != nil {
        for x in xs {
            h.Items[0].Do()
            let _ = flag.Length
        }
    }
    return 0
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "r22f1.gs"))
        using let comp = Compilation(resolver, ownsReferences: false, tree)
        let diags = comp.GetDiagnostics()
        Assert.Empty(diags)
    }

    @Fact
    func Round22_Finding2_ExtensionDeconstruct_InvariantGenericPlatformToNullableWidening() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconListPlatWiden5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildIGroupingRepeatedExtensionDeconstructImage("ExtDeconListPlatWiden5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
            let stringDef = RequireType(coreLib, "System.String")

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](PlatformTypeSymbol.Get(stringDef)),
                    out var listPlatStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringDef)),
                    out var listNullStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var listNonNullStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](listPlatStr, listNullStr),
                    out var okGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](listNonNullStr, listNullStr),
                    out var badInvGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](listPlatStr, listNonNullStr),
                    out var badPlatNonNullGroup,
                    ctx
                )
            )
            Assert.Null(okGroup.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(g object) { let (k, v) = g }", "r22f2.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive: IGrouping[List[string!], List[string?]] MUST infer T = List[string?] via platform-to-nullable widening.
            let okScope = BoundScope(nil, resolver)
            let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let okBinder = GSharpBinder(okScope, function: nil)
            let okStmt = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
            Assert.True(
                okStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", okGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var okStmts
                )
            )
            Assert.Empty(okBinder.Diagnostics)
            let decls = okStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, decls.Length)
            let elemArgs = ConversionMetadataHelpers.GetElementPositions(decls[0].Variable.Type)
            Assert.Equal(1, elemArgs.Length)
            Assert.Equal(ReferenceNullabilityKind.Nullable, elemArgs[0].ReferenceNullability)

            // Negatives: ordinary invariant `List[string]` vs `List[string?]` and illegal `List[string!] -> List[string]` MUST stay rejected.
            for badGrp in[]TypeSymbol{badInvGroup, badPlatNonNullGroup} {
                let badScope = BoundScope(nil, resolver)
                let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
                let badBinder = GSharpBinder(badScope, function: nil)
                let badStmt = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
                Assert.False(
                    badStmt.TryBindImportedDeconstruct(
                        BoundVariableExpression(nil, ParameterSymbol("g", badGrp)),
                        deconStmt.Identifiers,
                        deconStmt.Location,
                        isReadOnly: true,
                        out _
                    )
                )
            }
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round22_Finding3_ExtensionDeconstruct_DefersOpenContravariantGenericAndArrayPositionsUntilFixed() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconOpenContra5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildOpenContravariantDeferredPatternImage("ExtDeconOpenContra5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let actionDef = RequireType(coreLib, "System.Action`1")
            let objectDef = RequireType(coreLib, "System.Object")
            let stringDef = RequireType(coreLib, "System.String")

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    actionDef,
                    ImmutableArray.Create[TypeSymbol](objectDef),
                    out var actionObj,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    actionDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var actionStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](stringDef, actionObj),
                    out var okGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](stringDef, actionStr),
                    out var badGroup,
                    ctx
                )
            )
            Assert.Null(okGroup.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(g object) { let (k, c) = g }", "r22f3.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive 1: `IGrouping<string, Action<object>>` matches `IGrouping<T, Action<IEnumerable<T>>>` with T = string.
            let s1 = BoundScope(nil, resolver)
            let _ = s1.TryImport(ImportSymbol("N5144OpenGen", "N5144OpenGen", declaration: nil))
            let b1 = GSharpBinder(s1, function: nil)
            let sb1 = cast[StatementBinder](stmtField.GetValue(b1)!!)
            Assert.True(
                sb1.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", okGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var stmts1
                )
            )
            Assert.Empty(b1.Diagnostics)
            let d1 = stmts1.OfType[BoundVariableDeclaration]().ToArray()
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(stringDef, d1[0].Variable.Type))

            // Positive 2: `IGrouping<string, Action<object>>` matches `IGrouping<T, Action<T[]>>` with T = string.
            let s2 = BoundScope(nil, resolver)
            let _ = s2.TryImport(ImportSymbol("N5144OpenArr", "N5144OpenArr", declaration: nil))
            let b2 = GSharpBinder(s2, function: nil)
            let sb2 = cast[StatementBinder](stmtField.GetValue(b2)!!)
            Assert.True(
                sb2.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", okGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var stmts2
                )
            )
            Assert.Empty(b2.Diagnostics)
            let d2 = stmts2.OfType[BoundVariableDeclaration]().ToArray()
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(stringDef, d2[0].Variable.Type))

            // Negatives: `Action<string>` does NOT contravariantly accept `IEnumerable<string>` or `string[]`.
            let s3 = BoundScope(nil, resolver)
            let _ = s3.TryImport(ImportSymbol("N5144OpenGen", "N5144OpenGen", declaration: nil))
            let b3 = GSharpBinder(s3, function: nil)
            let sb3 = cast[StatementBinder](stmtField.GetValue(b3)!!)
            Assert.False(
                sb3.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", badGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )

            let s4 = BoundScope(nil, resolver)
            let _ = s4.TryImport(ImportSymbol("N5144OpenArr", "N5144OpenArr", declaration: nil))
            let b4 = GSharpBinder(s4, function: nil)
            let sb4 = cast[StatementBinder](stmtField.GetValue(b4)!!)
            Assert.False(
                sb4.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", badGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round22_Finding4_ExtensionDeconstruct_RankingProbeEnforcesNotNullAndNonNullClassConstraints() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconNotNullRank5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(
                extLibPath,
                BuildNotNullConstrainedMixedBoundsDeconstructImage("ExtDeconNotNullRank5144")
            )
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let actionDef = RequireType(coreLib, "System.Action`1")
            let objectDef = RequireType(coreLib, "System.Object")
            let stringDef = RequireType(coreLib, "System.String")

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    actionDef,
                    ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(objectDef)),
                    out var actionNullObj,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](actionNullObj, stringDef),
                    out var okGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](actionNullObj, NullableTypeSymbol.Get(stringDef)),
                    out var badNullGroup,
                    ctx
                )
            )
            Assert.Null(okGroup.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(g object) { let (first, count) = g }", "r22f4.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive 1 (`where T : notnull`): `IGrouping<Action<object?>, string>` MUST fix `T = string` (not widen to `object?`).
            let s1 = BoundScope(nil, resolver)
            let _ = s1.TryImport(ImportSymbol("N5144NotNull", "N5144NotNull", declaration: nil))
            let b1 = GSharpBinder(s1, function: nil)
            let sb1 = cast[StatementBinder](stmtField.GetValue(b1)!!)
            Assert.True(
                sb1.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", okGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var stmts1
                )
            )
            Assert.Empty(b1.Diagnostics)
            let d1 = stmts1.OfType[BoundVariableDeclaration]().ToArray()
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(stringDef, d1[0].Variable.Type))
            Assert.Equal(ReferenceNullabilityKind.NotNull, d1[0].Variable.Type.ReferenceNullability)

            // Positive 2 (`where T : class` non-null): `IGrouping<Action<object?>, string>` MUST likewise fix `T = string`.
            let s2 = BoundScope(nil, resolver)
            let _ = s2.TryImport(ImportSymbol("N5144ClassNN", "N5144ClassNN", declaration: nil))
            let b2 = GSharpBinder(s2, function: nil)
            let sb2 = cast[StatementBinder](stmtField.GetValue(b2)!!)
            Assert.True(
                sb2.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", okGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var stmts2
                )
            )
            Assert.Empty(b2.Diagnostics)
            let d2 = stmts2.OfType[BoundVariableDeclaration]().ToArray()
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(stringDef, d2[0].Variable.Type))
            Assert.Equal(ReferenceNullabilityKind.NotNull, d2[0].Variable.Type.ReferenceNullability)

            // Negative: `IGrouping<Action<object?>, string?>` has no non-null candidate -> MUST be rejected.
            let s3 = BoundScope(nil, resolver)
            let _ = s3.TryImport(ImportSymbol("N5144NotNull", "N5144NotNull", declaration: nil))
            let b3 = GSharpBinder(s3, function: nil)
            let sb3 = cast[StatementBinder](stmtField.GetValue(b3)!!)
            Assert.False(
                sb3.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", badNullGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    // -------------------------------------------------------------------------
    // 31. PR #6510 Review Round 23 regressions (ADR-0154 witnesses)
    // -------------------------------------------------------------------------

    @Fact
    func Round23_Finding1_ExtensionDeconstruct_RankingReusesAnnotatedConstraintValidation() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconAnnotConstrRank5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(
                extLibPath,
                BuildAnnotatedConstraintMixedBoundsDeconstructImage("ExtDeconAnnotConstrRank5144")
            )
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let actionDef = RequireType(coreLib, "System.Action`1")
            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
            let stringDef = RequireType(coreLib, "System.String")

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringDef)),
                    out var ienumNullStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    actionDef,
                    ImmutableArray.Create[TypeSymbol](ienumNullStr),
                    out var actionIenumNullStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var listStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringDef)),
                    out var listNullStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](actionIenumNullStr, listStr),
                    out var okGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](actionIenumNullStr, listNullStr),
                    out var badGroup,
                    ctx
                )
            )
            Assert.Null(okGroup.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(g object) { let (first, count) = g }", "r23f1.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive: `IGrouping<Action<IEnumerable<string?>>, List<string>>` with `where T : IEnumerable<string>`
            // MUST fix `T = List<string>` instead of widening to `IEnumerable<string?>`.
            let okScope = BoundScope(nil, resolver)
            let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let okBinder = GSharpBinder(okScope, function: nil)
            let okStmt = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
            Assert.True(
                okStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", okGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var okStmts
                )
            )
            Assert.Empty(okBinder.Diagnostics)
            let decls = okStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, decls.Length)
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(listStr, decls[0].Variable.Type))

            // Negative: `IGrouping<Action<IEnumerable<string?>>, List<string?>>` has no candidate satisfying `where T : IEnumerable<string>`.
            let badScope = BoundScope(nil, resolver)
            let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder = GSharpBinder(badScope, function: nil)
            let badStmt = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
            Assert.False(
                badStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", badGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round23_Finding2_ExtensionDeconstruct_NormalizesPlainLegacyImportedGenericInHandleBackedReceiver() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconPlainLegacyList5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildEnumerableListExtensionDeconstructImage("ExtDeconPlainLegacyList5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            // Plain legacy closed ImportedTypeSymbol (OpenDefinition == nil, TypeArguments empty).
            let plainLegacyList = ImportedTypeSymbol.Get(typeof(List[string]))
            Assert.Null(plainLegacyList.OpenDefinition)
            Assert.True(plainLegacyList.TypeArguments.IsDefaultOrEmpty)

            // Annotated legacy List<string?> carrying outer NullabilityAnnotatedTypeSymbol (`[1, 2]`).
            let annotatedLegacyList = NullabilityAnnotatedTypeSymbol(
                plainLegacyList,
                ImmutableArray.Create[uint8](1, 2)
            )

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](plainLegacyList),
                    out var ienumPlainLegacy,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](annotatedLegacyList),
                    out var ienumAnnotatedLegacy,
                    ctx
                )
            )
            Assert.Null(ienumPlainLegacy.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(xs object) { let (first, count) = xs }", "r23f2.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // 1. Plain legacy `ImportedTypeSymbol.Get(typeof(List<string>))` MUST infer `T = string`.
            let s1 = BoundScope(nil, resolver)
            let _ = s1.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let b1 = GSharpBinder(s1, function: nil)
            let sb1 = cast[StatementBinder](stmtField.GetValue(b1)!!)
            Assert.True(
                sb1.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("xs", ienumPlainLegacy)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var stmts1
                )
            )
            Assert.Empty(b1.Diagnostics)
            let d1 = stmts1.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, d1.Length)
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(TypeSymbol.String, d1[0].Variable.Type))
            Assert.Equal(ReferenceNullabilityKind.NotNull, d1[0].Variable.Type.ReferenceNullability)

            // 2. Annotated legacy `List<string?>` MUST preserve `T = string?`.
            let s2 = BoundScope(nil, resolver)
            let _ = s2.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let b2 = GSharpBinder(s2, function: nil)
            let sb2 = cast[StatementBinder](stmtField.GetValue(b2)!!)
            Assert.True(
                sb2.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("xs", ienumAnnotatedLegacy)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var stmts2
                )
            )
            Assert.Empty(b2.Diagnostics)
            let d2 = stmts2.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, d2.Length)
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(TypeSymbol.String, d2[0].Variable.Type))
            Assert.Equal(ReferenceNullabilityKind.Nullable, d2[0].Variable.Type.ReferenceNullability)
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    // -------------------------------------------------------------------------
    // 32. PR #6510 Review Round 24 regressions (ADR-0154 witnesses)
    // -------------------------------------------------------------------------

    @Fact
    func Round24_Finding1_ExtensionDeconstruct_PreservesLazyAnnotationCarrierInInferredBounds() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconLazyCarrier5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildEnumerableTExtensionDeconstructImage("ExtDeconLazyCarrier5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            // Annotated legacy `List<string?>` wrapped in a lazy `NullabilityAnnotatedTypeSymbol`.
            let annotatedList = NullabilityAnnotatedTypeSymbol(
                ImportedTypeSymbol.Get(typeof(List[string])),
                ImmutableArray.Create[uint8](1, 2)
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](annotatedList),
                    out var ienumOfAnnotatedList,
                    ctx
                )
            )
            Assert.Null(ienumOfAnnotatedList.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(xs object) { let (first, count) = xs }", "r24f1.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            let okScope = BoundScope(nil, resolver)
            let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let okBinder = GSharpBinder(okScope, function: nil)
            let okStmt = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
            Assert.True(
                okStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("xs", ienumOfAnnotatedList)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var okStmts
                )
            )
            Assert.Empty(okBinder.Diagnostics)
            let decls = okStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, decls.Length)
            let innerArgs = ConversionMetadataHelpers.GetElementPositions(decls[0].Variable.Type)
            Assert.Equal(1, innerArgs.Length)
            Assert.Equal(ReferenceNullabilityKind.Nullable, innerArgs[0].ReferenceNullability)
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round24_Finding2_ExtensionDeconstruct_NormalizesLegacyBoundsInVarianceAndContractChecks() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconLegacyMixedVar5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(
                extLibPath,
                BuildIGroupingRepeatedExtensionDeconstructImage("ExtDeconLegacyMixedVar5144")
            )
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            let objectDef = RequireType(coreLib, "System.Object")

            let legacyListStr = ImportedTypeSymbol.Get(typeof(List[string]))
            let legacyIenumStr = ImportedTypeSymbol.Get(typeof(System.Collections.Generic.IEnumerable[string]))
            let legacyIenumNullStr = NullabilityAnnotatedTypeSymbol(legacyIenumStr, ImmutableArray.Create[uint8](1, 2))

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](objectDef),
                    out var mdIenumObj,
                    ctx
                )
            )
            // Case A: legacy `List<string>` + metadata `object` -> T = object
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](legacyListStr, objectDef),
                    out var legacyListVsObjGroup,
                    ctx
                )
            )
            // Case B: legacy `IEnumerable<string>` + metadata `IEnumerable<object>` -> T = IEnumerable<object> (covariant!)
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](legacyIenumStr, mdIenumObj),
                    out var legacyIenumVsMdObjGroup,
                    ctx
                )
            )
            // Case C (negative): annotated legacy `IEnumerable<string?>` + metadata `IEnumerable<object>` -> MUST reject!
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](legacyIenumNullStr, mdIenumObj),
                    out var badLegacyNullGroup,
                    ctx
                )
            )
            Assert.Null(legacyListVsObjGroup.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(g object) { let (k, v) = g }", "r24f2.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive A: legacy List<string> + metadata object -> T = object.
            let s1 = BoundScope(nil, resolver)
            let _ = s1.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let b1 = GSharpBinder(s1, function: nil)
            let sb1 = cast[StatementBinder](stmtField.GetValue(b1)!!)
            Assert.True(
                sb1.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", legacyListVsObjGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var stmts1
                )
            )
            Assert.Empty(b1.Diagnostics)
            let d1 = stmts1.OfType[BoundVariableDeclaration]().ToArray()
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(objectDef, d1[0].Variable.Type))

            // Positive B: legacy IEnumerable<string> + metadata IEnumerable<object> -> T = IEnumerable<object>.
            let s2 = BoundScope(nil, resolver)
            let _ = s2.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let b2 = GSharpBinder(s2, function: nil)
            let sb2 = cast[StatementBinder](stmtField.GetValue(b2)!!)
            Assert.True(
                sb2.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", legacyIenumVsMdObjGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var stmts2
                )
            )
            Assert.Empty(b2.Diagnostics)
            let d2 = stmts2.OfType[BoundVariableDeclaration]().ToArray()
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(mdIenumObj, d2[0].Variable.Type))

            // Negative C: legacy IEnumerable<string?> + metadata IEnumerable<object> MUST stay rejected.
            let s3 = BoundScope(nil, resolver)
            let _ = s3.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let b3 = GSharpBinder(s3, function: nil)
            let sb3 = cast[StatementBinder](stmtField.GetValue(b3)!!)
            Assert.False(
                sb3.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", badLegacyNullGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round24_Finding3_ExtensionDeconstruct_PrefersAnnotatedPositionsOverRawSymbolicTypeArguments() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconSymAnnotList5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildEnumerableListExtensionDeconstructImage("ExtDeconSymAnnotList5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            // Symbolic `ImportedTypeSymbol` carrying non-empty `TypeArguments = [string]`, wrapped in
            // lazy `NullabilityAnnotatedTypeSymbol` with flags `[1, 2]` (`List<string?>`).
            let symbolicListStr = ImportedTypeSymbol.GetConstructed(
                typeof(List[string]),
                typeof(List[_]),
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
            )
            Assert.NotNull(symbolicListStr.OpenDefinition)
            Assert.False(symbolicListStr.TypeArguments.IsDefaultOrEmpty)
            let annotatedSymbolicList = NullabilityAnnotatedTypeSymbol(
                symbolicListStr,
                ImmutableArray.Create[uint8](1, 2)
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](annotatedSymbolicList),
                    out var ienumOfAnnotSymList,
                    ctx
                )
            )
            Assert.Null(ienumOfAnnotSymList.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(xs object) { let (first, count) = xs }", "r24f3.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            let okScope = BoundScope(nil, resolver)
            let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let okBinder = GSharpBinder(okScope, function: nil)
            let okStmt = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
            Assert.True(
                okStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("xs", ienumOfAnnotSymList)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var okStmts
                )
            )
            Assert.Empty(okBinder.Diagnostics)
            let decls = okStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, decls.Length)
            Assert.True(
                StatementBinderHandleQueries.AreSameImportedRuntimeType(TypeSymbol.String, decls[0].Variable.Type)
            )
            Assert.Equal(ReferenceNullabilityKind.Nullable, decls[0].Variable.Type.ReferenceNullability)
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    // -------------------------------------------------------------------------
    // 33. PR #6510 Review Round 25 regressions (ADR-0154 witnesses)
    // -------------------------------------------------------------------------

    @Fact
    func Round25_Finding1_ContractCheck_SeesLazyAnnotationsBeneathOuterNullableOrPlatformWrapper() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let ctx = CompilationImportContext(set)

        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
        let stringDef = RequireType(coreLib, "System.String")

        let legacyIenumStr = ImportedTypeSymbol.Get(typeof(System.Collections.Generic.IEnumerable[string]))
        // `IEnumerable[string?]?` and `IEnumerable[string?]!`: outer `?`/`!` wrapping lazy `NullabilityAnnotatedTypeSymbol`.
        let legacyIenumNullStrNullable = NullableTypeSymbol.Get(
            NullabilityAnnotatedTypeSymbol(legacyIenumStr, ImmutableArray.Create[uint8](1, 2))
        )
        let legacyIenumNullStrPlatform = PlatformTypeSymbol.Get(
            NullabilityAnnotatedTypeSymbol(legacyIenumStr, ImmutableArray.Create[uint8](1, 2))
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                ienumDef,
                ImmutableArray.Create[TypeSymbol](stringDef),
                out var mdIenumNonNullStr,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                ienumDef,
                ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(stringDef)),
                out var mdIenumNullStr,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](legacyIenumNullStrNullable),
                out var srcListNullable,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](legacyIenumNullStrPlatform),
                out var srcListPlatform,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(mdIenumNonNullStr)),
                out var tgtListNonNullElem,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(mdIenumNullStr)),
                out var tgtListNullElem,
                ctx
            )
        )
        Assert.Null(srcListNullable.ClrType)

        // Invariant `List[IEnumerable[string?]?]` and `List[IEnumerable[string?]!]` MUST reject `List[IEnumerable[string]?]`.
        Assert.False(
            StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                srcListNullable,
                tgtListNonNullElem,
                out _
            )
        )
        Assert.False(
            StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                srcListPlatform,
                tgtListNonNullElem,
                out _
            )
        )
        // Matching `List[IEnumerable[string?]?]` MUST succeed.
        Assert.True(
            StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                srcListNullable,
                tgtListNullElem,
                out _
            )
        )
    }

    @Fact
    func Round25_Finding2_ExtensionDeconstruct_LegacyNormalizerPreservesLazyAnnotationsBeneathOuterNullable() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconOuterNullAnnot5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(
                extLibPath,
                BuildIGroupingRepeatedExtensionDeconstructImage("ExtDeconOuterNullAnnot5144")
            )
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            let objectDef = RequireType(coreLib, "System.Object")

            let legacyIenumStr = ImportedTypeSymbol.Get(typeof(System.Collections.Generic.IEnumerable[string]))
            // Legacy `IEnumerable[string?]?`: outer Nullable wrapping lazy NullabilityAnnotatedTypeSymbol.
            let legacyIenumNullStrNullable = NullableTypeSymbol.Get(
                NullabilityAnnotatedTypeSymbol(legacyIenumStr, ImmutableArray.Create[uint8](1, 2))
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](objectDef),
                    out var mdIenumNonNullObj,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(objectDef)),
                    out var mdIenumNullObj,
                    ctx
                )
            )
            // Negative: `IGrouping[IEnumerable[string?]?, IEnumerable[object]?]` MUST reject (cannot drop `string?` to `object`).
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](
                        legacyIenumNullStrNullable,
                        NullableTypeSymbol.Get(mdIenumNonNullObj)
                    ),
                    out var badGroup,
                    ctx
                )
            )
            // Positive: `IGrouping[IEnumerable[string?]?, IEnumerable[object?]?]` MUST infer `T = IEnumerable[object?]?`.
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](
                        legacyIenumNullStrNullable,
                        NullableTypeSymbol.Get(mdIenumNullObj)
                    ),
                    out var okGroup,
                    ctx
                )
            )
            Assert.Null(badGroup.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(g object) { let (k, v) = g }", "r25f2.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            let badScope = BoundScope(nil, resolver)
            let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder = GSharpBinder(badScope, function: nil)
            let badStmt = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
            Assert.False(
                badStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", badGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )

            let okScope = BoundScope(nil, resolver)
            let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let okBinder = GSharpBinder(okScope, function: nil)
            let okStmt = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
            Assert.True(
                okStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", okGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var okStmts
                )
            )
            Assert.Empty(okBinder.Diagnostics)
            let decls = okStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(ReferenceNullabilityKind.Nullable, decls[0].Variable.Type.ReferenceNullability)
            let innerArgs = ConversionMetadataHelpers.GetElementPositions(decls[0].Variable.Type)
            Assert.Equal(1, innerArgs.Length)
            Assert.Equal(ReferenceNullabilityKind.Nullable, innerArgs[0].ReferenceNullability)
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round25_Finding3_ContractCheck_PreservesLegacyAnnotatedArrayElementNullability() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let ctx = CompilationImportContext(set)

        let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
        let stringDef = RequireType(coreLib, "System.String")

        // Legacy annotated `string?[]` inside a handle-backed `IEnumerable<string?[]>`.
        let legacyNullStrArr = NullabilityAnnotatedTypeSymbol(
            ImportedTypeSymbol.Get(typeof([]string)),
            ImmutableArray.Create[uint8](1, 2)
        )
        let mdNonNullStrArr = MetadataArrayTypeSymbol(stringDef, isVector: true, ownerImageSet: set)
        let mdNullStrArr = MetadataArrayTypeSymbol(
            NullableTypeSymbol.Get(stringDef),
            isVector: true,
            ownerImageSet: set
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                ienumDef,
                ImmutableArray.Create[TypeSymbol](legacyNullStrArr),
                out var srcIenumLegacyNullArr,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                ienumDef,
                ImmutableArray.Create[TypeSymbol](mdNonNullStrArr),
                out var tgtIenumNonNullArr,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                ienumDef,
                ImmutableArray.Create[TypeSymbol](mdNullStrArr),
                out var tgtIenumNullArr,
                ctx
            )
        )
        Assert.Null(srcIenumLegacyNullArr.ClrType)

        // `IEnumerable<string?[]>` (legacy annotated element) MUST reject `IEnumerable<string[]>` and accept `IEnumerable<string?[]>`.
        Assert.False(
            StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                srcIenumLegacyNullArr,
                tgtIenumNonNullArr,
                out _
            )
        )
        Assert.True(
            StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                srcIenumLegacyNullArr,
                tgtIenumNullArr,
                out _
            )
        )
    }

    @Fact
    func Round25_Finding4_ExtensionDeconstruct_LegacyArrayArgumentsInferCovariantReferenceElementType() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconLegacyArrIGrp5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildIGroupingArrayExtensionDeconstructImage("ExtDeconLegacyArrIGrp5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let objectDef = RequireType(coreLib, "System.Object")
            let legacyStrArr = ImportedTypeSymbol.Get(typeof([]string))
            let legacyObjArr = ImportedTypeSymbol.Get(typeof([]object))
            let legacyNullStrArr = NullabilityAnnotatedTypeSymbol(legacyStrArr, ImmutableArray.Create[uint8](1, 2))
            let legacyNullObjArr = NullabilityAnnotatedTypeSymbol(legacyObjArr, ImmutableArray.Create[uint8](1, 2))

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](legacyStrArr, legacyObjArr),
                    out var okLegacyArrGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](legacyNullStrArr, legacyNullObjArr),
                    out var okLegacyNullArrGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](legacyStrArr, legacyNullObjArr),
                    out var badMixedNullArrGroup,
                    ctx
                )
            )
            Assert.Null(okLegacyArrGroup.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(g object) { let (v, c) = g }", "r25f4.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive 1: legacy `string[]` + legacy `object[]` -> infers `T = object` (`NotNull`).
            let s1 = BoundScope(nil, resolver)
            let _ = s1.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let b1 = GSharpBinder(s1, function: nil)
            let sb1 = cast[StatementBinder](stmtField.GetValue(b1)!!)
            Assert.True(
                sb1.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", okLegacyArrGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var stmts1
                )
            )
            Assert.Empty(b1.Diagnostics)
            let d1 = stmts1.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, d1.Length)
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(objectDef, d1[0].Variable.Type))
            Assert.Equal(ReferenceNullabilityKind.NotNull, d1[0].Variable.Type.ReferenceNullability)

            // Positive 2: legacy annotated `string?[]` + `object?[]` -> infers `T = object?` (`Nullable`).
            let s2 = BoundScope(nil, resolver)
            let _ = s2.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let b2 = GSharpBinder(s2, function: nil)
            let sb2 = cast[StatementBinder](stmtField.GetValue(b2)!!)
            Assert.True(
                sb2.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", okLegacyNullArrGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var stmts2
                )
            )
            Assert.Empty(b2.Diagnostics)
            let d2 = stmts2.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(ReferenceNullabilityKind.Nullable, d2[0].Variable.Type.ReferenceNullability)

            // Negative: legacy `string[]` + `object?[]` MUST reject mutable-array element nullability mismatch.
            let s3 = BoundScope(nil, resolver)
            let _ = s3.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let b3 = GSharpBinder(s3, function: nil)
            let sb3 = cast[StatementBinder](stmtField.GetValue(b3)!!)
            Assert.True(
                sb3.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", badMixedNullArrGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
            Assert.NotEmpty(b3.Diagnostics)
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    // -------------------------------------------------------------------------
    // 34. PR #6510 Review Round 26 regressions (ADR-0154 witnesses)
    // -------------------------------------------------------------------------

    @Fact
    func Round26_Finding1_ExtensionDeconstruct_DelegateConformancePermitsPlatformParameterBoundsWhileKeepingContainerStrict() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconDelConf5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildIGroupingRepeatedExtensionDeconstructImage("ExtDeconDelConf5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let actionDef = RequireType(coreLib, "System.Action`1")
            let func1Def = RequireType(coreLib, "System.Func`1")
            let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
            let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
            let stringDef = RequireType(coreLib, "System.String")

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    actionDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var actionStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    actionDef,
                    ImmutableArray.Create[TypeSymbol](PlatformTypeSymbol.Get(stringDef)),
                    out var actionPlatStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    func1Def,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var funcStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    func1Def,
                    ImmutableArray.Create[TypeSymbol](PlatformTypeSymbol.Get(stringDef)),
                    out var funcPlatStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var ienumStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    ienumDef,
                    ImmutableArray.Create[TypeSymbol](PlatformTypeSymbol.Get(stringDef)),
                    out var ienumPlatStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](stringDef),
                    out var listStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    listDef,
                    ImmutableArray.Create[TypeSymbol](PlatformTypeSymbol.Get(stringDef)),
                    out var listPlatStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    actionDef,
                    ImmutableArray.Create[TypeSymbol](listStr),
                    out var actionListStr,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    actionDef,
                    ImmutableArray.Create[TypeSymbol](listPlatStr),
                    out var actionListPlatStr,
                    ctx
                )
            )

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](actionStr, actionPlatStr),
                    out var okActionGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](funcPlatStr, funcStr),
                    out var okFuncGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](ienumStr, ienumPlatStr),
                    out var badContainerGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](actionListStr, actionListPlatStr),
                    out var badNestedContainerGroup,
                    ctx
                )
            )
            Assert.Null(okActionGroup.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(g object) { let (k, v) = g }", "r26f1.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positives: delegate conformance permits `Action[string]` <-> `Action[string!]` and `Func[string!]` <-> `Func[string]`.
            for okGrp in[]TypeSymbol{okActionGroup, okFuncGroup} {
                let okScope = BoundScope(nil, resolver)
                let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
                let okBinder = GSharpBinder(okScope, function: nil)
                let okStmt = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
                Assert.True(
                    okStmt.TryBindImportedDeconstruct(
                        BoundVariableExpression(nil, ParameterSymbol("g", okGrp)),
                        deconStmt.Identifiers,
                        deconStmt.Location,
                        isReadOnly: true,
                        out _
                    )
                )
                Assert.Empty(okBinder.Diagnostics)
            }

            // Negatives: non-delegate container `IEnumerable[string]`/`IEnumerable[string!]` and nested container
            // `Action[List[string]]`/`Action[List[string!]]` MUST stay rejected.
            for badGrp in[]TypeSymbol{badContainerGroup, badNestedContainerGroup} {
                let badScope = BoundScope(nil, resolver)
                let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
                let badBinder = GSharpBinder(badScope, function: nil)
                let badStmt = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
                Assert.False(
                    badStmt.TryBindImportedDeconstruct(
                        BoundVariableExpression(nil, ParameterSymbol("g", badGrp)),
                        deconStmt.Identifiers,
                        deconStmt.Location,
                        isReadOnly: true,
                        out _
                    )
                )
            }
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round26_Finding2_ExtensionDeconstruct_RankingAndConstraintCheckNormalizeLegacyReferenceCandidate() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconLegacyClassDisp5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(
                extLibPath,
                BuildClassIDisposableConstrainedMixedBoundsDeconstructImage("ExtDeconLegacyClassDisp5144")
            )
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let actionDef = RequireType(coreLib, "System.Action`1")
            let objectDef = RequireType(coreLib, "System.Object")
            let memStreamDef = RequireType(coreLib, "System.IO.MemoryStream")
            let legacyMemStream = ImportedTypeSymbol.Get(typeof(MemoryStream))

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    actionDef,
                    ImmutableArray.Create[TypeSymbol](objectDef),
                    out var actionObj,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](actionObj, legacyMemStream),
                    out var okGroup,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](actionObj, NullableTypeSymbol.Get(legacyMemStream)),
                    out var badNullGroup,
                    ctx
                )
            )
            Assert.Null(okGroup.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(g object) { let (first, count) = g }", "r26f2.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positive: legacy `ImportedTypeSymbol(MemoryStream)` MUST satisfy `where T : class, IDisposable` and beat `object`.
            let okScope = BoundScope(nil, resolver)
            let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let okBinder = GSharpBinder(okScope, function: nil)
            let okStmt = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
            Assert.True(
                okStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", okGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out var okStmts
                )
            )
            Assert.Empty(okBinder.Diagnostics)
            let decls = okStmts.OfType[BoundVariableDeclaration]().ToArray()
            Assert.Equal(2, decls.Length)
            Assert.True(StatementBinderHandleQueries.AreSameImportedRuntimeType(memStreamDef, decls[0].Variable.Type))

            // Negative: nullable legacy `MemoryStream?` MUST still be rejected by non-null `where T : class, IDisposable`.
            let badScope = BoundScope(nil, resolver)
            let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder = GSharpBinder(badScope, function: nil)
            let badStmt = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
            Assert.False(
                badStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", badNullGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    // -------------------------------------------------------------------------
    // 35. PR #6510 Review Round 27 regressions (ADR-0154 witnesses)
    // -------------------------------------------------------------------------

    @Fact
    func Round27_Finding1_ExtensionDeconstruct_MixedNineElementTupleAliasAndMetadataValueTuple() {
        let extLibPath = Path.Combine(
            Path.GetDirectoryName(typeof(Issue5144StatementBinderHandleBackedTests).Assembly.Location)!!,
            "ExtDeconTuple9IGrp5144_" + Guid.NewGuid().ToString("N") + ".dll"
        )
        try {
            File.WriteAllBytes(extLibPath, BuildIGroupingRepeatedExtensionDeconstructImage("ExtDeconTuple9IGrp5144"))
            using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{extLibPath})
            let set = resolver.ImageSet!!
            let coreLib = set.FindModule("System.Private.CoreLib")!!
            let ctx = CompilationImportContext(set)

            let igroupingDef = set.GetTypeSymbol(set.TryResolveName("System.Linq.IGrouping`2")!!)!!
            let vt8Def = RequireType(coreLib, "System.ValueTuple`8")
            let vt2Def = RequireType(coreLib, "System.ValueTuple`2")
            let stringDef = RequireType(coreLib, "System.String")

            // 9-element TupleTypeSymbol: (int32 x 8, string)
            let tuple9 = TupleTypeSymbol.Get(
                ImmutableArray.Create[TypeSymbol](
                    TypeSymbol.Int32,
                    TypeSymbol.Int32,
                    TypeSymbol.Int32,
                    TypeSymbol.Int32,
                    TypeSymbol.Int32,
                    TypeSymbol.Int32,
                    TypeSymbol.Int32,
                    TypeSymbol.Int32,
                    TypeSymbol.String
                )
            )
            // Equivalent 9-element metadata ValueTuple`8<int32 x 7, ValueTuple`2<int32, string>>
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    vt2Def,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, stringDef),
                    out var rest2NonNull,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    vt2Def,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, NullableTypeSymbol.Get(stringDef)),
                    out var rest2Nullable,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    vt8Def,
                    ImmutableArray.Create[TypeSymbol](
                        TypeSymbol.Int32,
                        TypeSymbol.Int32,
                        TypeSymbol.Int32,
                        TypeSymbol.Int32,
                        TypeSymbol.Int32,
                        TypeSymbol.Int32,
                        TypeSymbol.Int32,
                        rest2NonNull
                    ),
                    out var mdVt9NonNull,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    vt8Def,
                    ImmutableArray.Create[TypeSymbol](
                        TypeSymbol.Int32,
                        TypeSymbol.Int32,
                        TypeSymbol.Int32,
                        TypeSymbol.Int32,
                        TypeSymbol.Int32,
                        TypeSymbol.Int32,
                        TypeSymbol.Int32,
                        rest2Nullable
                    ),
                    out var mdVt9Nullable,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](tuple9, mdVt9NonNull),
                    out var okGroup1,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](mdVt9NonNull, tuple9),
                    out var okGroup2,
                    ctx
                )
            )
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    igroupingDef,
                    ImmutableArray.Create[TypeSymbol](tuple9, mdVt9Nullable),
                    out var badGroup,
                    ctx
                )
            )
            Assert.Null(okGroup1.ClrType)

            let tree = SyntaxTree.Parse(SourceText.From("func Use(g object) { let (k, v) = g }", "r27f1.gs"))
            let deconStmt = tree.Root.DescendantNodes().OfType[TupleDeconstructionStatementSyntax]().First()
            let stmtField = typeof(GSharpBinder).GetField(
                "statements",
                BindingFlags.Instance | BindingFlags.NonPublic
            )!!

            // Positives: both orderings of mixed 9-element TupleTypeSymbol & metadata ValueTuple`8 MUST succeed.
            for okGrp in[]TypeSymbol{okGroup1, okGroup2} {
                let okScope = BoundScope(nil, resolver)
                let _ = okScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
                let okBinder = GSharpBinder(okScope, function: nil)
                let okStmt = cast[StatementBinder](stmtField.GetValue(okBinder)!!)
                Assert.True(
                    okStmt.TryBindImportedDeconstruct(
                        BoundVariableExpression(nil, ParameterSymbol("g", okGrp)),
                        deconStmt.Identifiers,
                        deconStmt.Location,
                        isReadOnly: true,
                        out _
                    )
                )
                Assert.Empty(okBinder.Diagnostics)
            }

            // Negative: mismatched 9th element (`string` vs `string?`) MUST be rejected.
            let badScope = BoundScope(nil, resolver)
            let _ = badScope.TryImport(ImportSymbol("N5144", "N5144", declaration: nil))
            let badBinder = GSharpBinder(badScope, function: nil)
            let badStmt = cast[StatementBinder](stmtField.GetValue(badBinder)!!)
            Assert.False(
                badStmt.TryBindImportedDeconstruct(
                    BoundVariableExpression(nil, ParameterSymbol("g", badGroup)),
                    deconStmt.Identifiers,
                    deconStmt.Location,
                    isReadOnly: true,
                    out _
                )
            )
        } finally {
            if File.Exists(extLibPath) {
                File.Delete(extLibPath)
            }
        }
    }

    @Fact
    func Round27_Finding2_ContractCheck_IncludesEnclosingGenericArgumentsForNestedSourceStructsAndInterfaces() {
        using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.Default()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let ctx = CompilationImportContext(set)

        let source = `
package Test5144

class Outer[T] {
    public class Inner[U] { }
    public interface IInner[U] { }
}

func Probe(
    a Outer[string].Inner[int32],
    b Outer[string?].Inner[int32],
    c Outer[string].IInner[int32],
    d Outer[string?].IInner[int32]
) { }
`
        let tree = SyntaxTree.Parse(SourceText.From(source, "r27f2.gs"))
        using let comp = Compilation(resolver, ownsReferences: false, tree)
        Assert.Empty(comp.GetDiagnostics())
        let probe = comp.GlobalScope.Functions.First((f FunctionSymbol) -> f.Name == "Probe")
        let innerNonNull = probe.Parameters[0].Type
        let innerNullable = probe.Parameters[1].Type
        let ifaceNonNull = probe.Parameters[2].Type
        let ifaceNullable = probe.Parameters[3].Type

        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let ienumDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](innerNonNull),
                out var listInnerNonNull,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](innerNullable),
                out var listInnerNullable,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                ienumDef,
                ImmutableArray.Create[TypeSymbol](innerNonNull),
                out var ienumInnerNonNull,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                ienumDef,
                ImmutableArray.Create[TypeSymbol](innerNullable),
                out var ienumInnerNullable,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                ienumDef,
                ImmutableArray.Create[TypeSymbol](ifaceNonNull),
                out var ienumIfaceNonNull,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                ienumDef,
                ImmutableArray.Create[TypeSymbol](ifaceNullable),
                out var ienumIfaceNullable,
                ctx
            )
        )
        Assert.Null(listInnerNonNull.ClrType)

        // Both invariant `List[...]` AND covariant `IEnumerable[...]` MUST reject enclosing `T` nullability mismatch
        // on nested source classes (`Outer[string].Inner[int32]` vs `Outer[string?].Inner[int32]`) and interfaces.
        Assert.False(
            StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                listInnerNonNull,
                listInnerNullable,
                out _
            )
        )
        Assert.False(
            StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                ienumInnerNonNull,
                ienumInnerNullable,
                out _
            )
        )
        Assert.True(
            StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                ienumInnerNonNull,
                ienumInnerNonNull,
                out _
            )
        )

        Assert.False(
            StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                ienumIfaceNonNull,
                ienumIfaceNullable,
                out _
            )
        )
        Assert.True(
            StatementBinderHandleQueries.IsHandleBackedExtensionReceiverContractCompatible(
                ienumIfaceNonNull,
                ienumIfaceNonNull,
                out _
            )
        )
    }

    // -------------------------------------------------------------------------
    // Helpers & synthetic PE builders
    // -------------------------------------------------------------------------

    shared {
        private let DotClrTypePattern Regex = Regex(`\.ClrType\b`, RegexOptions.Compiled)
        private let PatternClrTypePattern Regex = Regex(`\bClrType\s*:`, RegexOptions.Compiled)

        private func HandleResolver() ReferenceResolver {
            using let _ = MetadataModel.Override(MetadataModelMode.Handles)
            let resolver = ReferenceResolver.Default()
            Assert.NotNull(resolver.ImageSet)
            return resolver
        }

        private func RequireType(module MetadataModule, fullName string) MetadataTypeSymbol {
            Assert.True(
                module.TryGetDefinition(fullName, out var handle),
                "Missing type $fullName in ${module.Identity.Name}"
            )
            return module.GetTypeSymbol(handle)
        }

        private func MakeSourceStruct(name string) StructSymbol {
            let tree = SyntaxTree.Parse(SourceText.From("package Test5144\nstruct $name {}", "test_struct.gs"))
            let decl = tree.Root.Members.OfType[StructDeclarationSyntax]().First()
            return StructSymbol(
                name,
                ImmutableArray[FieldSymbol].Empty,
                Accessibility.Public,
                decl,
                "Test5144",
                isData: false,
                isInline: false,
                isClass: false
            )
        }

        private func MakeSourceClass(name string, importedBase TypeSymbol? = nil) StructSymbol {
            let tree = SyntaxTree.Parse(SourceText.From("package Test5144\nclass $name {}", "test.gs"))
            let decl = tree.Root.Members.OfType[StructDeclarationSyntax]().First()
            let sym = StructSymbol(
                name,
                ImmutableArray[FieldSymbol].Empty,
                Accessibility.Public,
                decl,
                "Test5144",
                isData: false,
                isInline: false,
                isClass: true
            )
            if importedBase != nil {
                sym.SetImportedBaseType(importedBase)
            }
            return sym
        }

        private func BuildImageSetWithCustomImages(customImages ...[]uint8) ReferenceImageSet {
            using let resolver = HandleResolver()
            let hostSet = resolver.ImageSet!!
            let builder = ImmutableArray.CreateBuilder[ReferenceImage](customImages.Length + hostSet.Modules.Length)
            for bytes in customImages {
                builder.Add(ReferenceImage(bytes, nil, true))
            }
            for mod in hostSet.Modules {
                builder.Add(ReferenceImage(mod.Image, mod.Path, mod.IsSearched))
            }
            return ReferenceImageSet(builder.MoveToImmutable())
        }

        private func EmitWithMetadataMode(source string, mode MetadataModelMode)([]uint8, int64) {
            using let modeOverride = MetadataModel.Override(mode)
            using let measurements = CompilationMeasurements.Start("test")
            using let resolver = SampleReferences.CreateResolver()
            let tree = SyntaxTree.Parse(SourceText.From(source, "stmt_parity.gs"))
            using let compilation = Compilation(resolver, ownsReferences: false, tree){
                DebugInformation = DebugInformationOptions{Deterministic: true}
            }
            using let stream = MemoryStream()
            let result = compilation.Emit(
                peStream: stream,
                pdbStream: nil,
                refStream: nil,
                assemblyName: "StmtParity5144",
                assemblyVersion: "1.0.0.0"
            )
            Assert.True(
                result.Success,
                string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}"))
            )
            let disagreements = measurements.GetCounter(MetadataModelComparison.CounterName)
            return (stream.ToArray(), disagreements)
        }

        private func SerializePe(mb MetadataBuilder) []uint8 {
            let peBuilder = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(mb),
                BlobBuilder()
            )
            let peBlob = BlobBuilder()
            let _ = peBuilder.Serialize(peBlob)
            return peBlob.ToArray()
        }

        private func InitBuilder(assemblyName string)(MetadataBuilder, AssemblyReferenceHandle, TypeReferenceHandle) {
            let mb = MetadataBuilder()
            let _ = mb.AddModule(
                0,
                mb.GetOrAddString(assemblyName + ".dll"),
                mb.GetOrAddGuid(Guid.NewGuid()),
                default(GuidHandle),
                default(GuidHandle)
            )
            let _ = mb.AddAssembly(
                mb.GetOrAddString(assemblyName),
                Version(1, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                AssemblyHashAlgorithm.None
            )
            let _ = mb.AddTypeDefinition(
                default(TypeAttributes),
                default(StringHandle),
                mb.GetOrAddString("<Module>"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let runtimeRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Runtime"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let objRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Object"))
            return (mb, runtimeRef, objRef)
        }

        private func BuildSimpleClassImage(assemblyName string, ns string, name string) []uint8 {
            let (mb, _, objRef) = InitBuilder(assemblyName)
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString(ns),
                mb.GetOrAddString(name),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            return SerializePe(mb)
        }

        private func BuildExceptionSubclassImage(assemblyName string, ns string, name string) []uint8 {
            let (mb, runtimeRef, _) = InitBuilder(assemblyName)
            let exRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Exception"))
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString(ns),
                mb.GetOrAddString(name),
                exRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            return SerializePe(mb)
        }

        private func BuildSpoofedGenericInterfaceImage(
            assemblyName string,
            ifaceNamespace string,
            ifaceName string,
            implName string
        ) []uint8 {
            let (mb, _, objRef) = InitBuilder(assemblyName)
            let ifaceDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString(ifaceNamespace),
                mb.GetOrAddString(ifaceName),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = mb.AddGenericParameter(ifaceDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)

            let implDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString(implName),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let specBlob = BlobBuilder()
            let specEnc = BlobEncoder(specBlob)
                .TypeSpecificationSignature()
                .GenericInstantiation(ifaceDef, 1, isValueType: false)
            specEnc.AddArgument().String()
            let ifaceSpec = mb.AddTypeSpecification(mb.GetOrAddBlob(specBlob))
            let _ = mb.AddInterfaceImplementation(implDef, ifaceSpec)
            return SerializePe(mb)
        }

        private func AddNullable2Attribute(
            mb MetadataBuilder,
            runtimeRef AssemblyReferenceHandle,
            target EntityHandle
        ) {
            let nullableAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableAttribute")
            )
            let ctorSig = BlobBuilder()
            BlobEncoder(ctorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ctorRef = mb.AddMemberReference(nullableAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ctorSig))
            let blob = BlobBuilder()
            blob.WriteUInt16(0x0001)
            blob.WriteByte(2)
            blob.WriteUInt16(0)
            let _ = mb.AddCustomAttribute(target, ctorRef, mb.GetOrAddBlob(blob))
        }

        private func BuildPatternEnumerableImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let enumeratorHandle = MetadataTokens.TypeDefinitionHandle(2)

            // Enumerator methods: MoveNext() -> bool, get_Current() -> string (with [Nullable(2)] on property)
            let moveNextSig = BlobBuilder()
            BlobEncoder(moveNextSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Boolean(),
                (p ParametersEncoder) -> { }
            )
            let moveNext = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("MoveNext"),
                mb.GetOrAddBlob(moveNextSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let getCurrentSig = BlobBuilder()
            BlobEncoder(getCurrentSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().String(),
                (p ParametersEncoder) -> { }
            )
            let getCurrent = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("get_Current"),
                mb.GetOrAddBlob(getCurrentSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let propSig = BlobBuilder()
            BlobEncoder(propSig).PropertySignature(isInstanceProperty: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().String(),
                (p ParametersEncoder) -> { }
            )
            let currentProp = mb.AddProperty(
                PropertyAttributes.None,
                mb.GetOrAddString("Current"),
                mb.GetOrAddBlob(propSig)
            )
            mb.AddMethodSemantics(currentProp, MethodSemanticsAttributes.Getter, getCurrent)
            AddNullable2Attribute(mb, runtimeRef, currentProp)

            // CustomSeq method: GetEnumerator() -> CustomEnumerator
            let getEnumSig = BlobBuilder()
            BlobEncoder(getEnumSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Type(enumeratorHandle, isValueType: false),
                (p ParametersEncoder) -> { }
            )
            let getEnum = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("GetEnumerator"),
                mb.GetOrAddBlob(getEnumSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            // TypeDef row 2: N5144.CustomEnumerator
            let actualEnumDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("CustomEnumerator"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                moveNext
            )
            mb.AddPropertyMap(actualEnumDef, currentProp)

            // TypeDef row 3: N5144.CustomSeq
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("CustomSeq"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                getEnum
            )
            return SerializePe(mb)
        }

        private func BuildPatternAsyncEnumerableImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let enumeratorHandle = MetadataTokens.TypeDefinitionHandle(2)
            let vtBoolRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Threading.Tasks"),
                mb.GetOrAddString("ValueTask`1")
            )

            let moveNextAsyncSig = BlobBuilder()
            BlobEncoder(moveNextAsyncSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> {
                    let g = r.Type().GenericInstantiation(vtBoolRef, 1, isValueType: true)
                    g.AddArgument().Boolean()
                },
                (p ParametersEncoder) -> { }
            )
            let moveNextAsync = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("MoveNextAsync"),
                mb.GetOrAddBlob(moveNextAsyncSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let getCurrentSig = BlobBuilder()
            BlobEncoder(getCurrentSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().String(),
                (p ParametersEncoder) -> { }
            )
            let getCurrent = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("get_Current"),
                mb.GetOrAddBlob(getCurrentSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let propSig = BlobBuilder()
            BlobEncoder(propSig).PropertySignature(isInstanceProperty: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().String(),
                (p ParametersEncoder) -> { }
            )
            let currentProp = mb.AddProperty(
                PropertyAttributes.None,
                mb.GetOrAddString("Current"),
                mb.GetOrAddBlob(propSig)
            )
            mb.AddMethodSemantics(currentProp, MethodSemanticsAttributes.Getter, getCurrent)
            AddNullable2Attribute(mb, runtimeRef, currentProp)

            let getAsyncEnumSig = BlobBuilder()
            BlobEncoder(getAsyncEnumSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Type(enumeratorHandle, isValueType: false),
                (p ParametersEncoder) -> { }
            )
            let getAsyncEnum = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("GetAsyncEnumerator"),
                mb.GetOrAddBlob(getAsyncEnumSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            let actualEnumDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("CustomAsyncEnumerator"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                moveNextAsync
            )
            mb.AddPropertyMap(actualEnumDef, currentProp)

            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("CustomAsyncSeq"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                getAsyncEnum
            )
            return SerializePe(mb)
        }

        private func BuildRefStructAndSpoofDisposableImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let valueTypeRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("ValueType")
            )
            let coreValueTaskRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Threading.Tasks"),
                mb.GetOrAddString("ValueTask")
            )
            let byRefLikeAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("IsByRefLikeAttribute")
            )
            let voidSig = BlobBuilder()
            BlobEncoder(voidSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let voidSigBlob = mb.GetOrAddBlob(voidSig)
            let byRefCtorRef = mb.AddMemberReference(byRefLikeAttrRef, mb.GetOrAddString(".ctor"), voidSigBlob)

            let coreVtSig = BlobBuilder()
            BlobEncoder(coreVtSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Type(coreValueTaskRef, isValueType: true),
                (p ParametersEncoder) -> { }
            )
            let spoofVtHandle = MetadataTokens.TypeDefinitionHandle(2)
            let spoofVtSig = BlobBuilder()
            BlobEncoder(spoofVtSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Type(spoofVtHandle, isValueType: true),
                (p ParametersEncoder) -> { }
            )

            // Methods in exact TypeDef order:
            // TypeDef 2: spoofed System.Threading.Tasks.ValueTask (no methods)
            // TypeDef 3: spoofed System.IDisposable (1 method: Dispose)
            let spoofIfaceDispose = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual |
                MethodAttributes.HideBySig | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Dispose"),
                voidSigBlob,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            // TypeDef 4: N5144.ExplicitSpoofDisposable (1 private method implementing spoofed IDisposable)
            let explicitSpoofDispose = mb.AddMethodDefinition(
                MethodAttributes.Private | MethodAttributes.Final | MethodAttributes.Virtual |
                MethodAttributes.HideBySig | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("System.IDisposable.Dispose"),
                voidSigBlob,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            // TypeDef 5: N5144.RefPatternResource (Dispose + core ValueTask DisposeAsync)
            let refDispose = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Dispose"),
                voidSigBlob,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let _ = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("DisposeAsync"),
                mb.GetOrAddBlob(coreVtSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            // TypeDef 6: N5144.SpoofValueTaskResource (DisposeAsync returning spoofed ValueTask)
            let spoofVtDisposeAsync = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("DisposeAsync"),
                mb.GetOrAddBlob(spoofVtSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            // TypeDef 2: spoofed System.Threading.Tasks.ValueTask
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Sealed | TypeAttributes.SequentialLayout,
                mb.GetOrAddString("System.Threading.Tasks"),
                mb.GetOrAddString("ValueTask"),
                valueTypeRef,
                MetadataTokens.FieldDefinitionHandle(1),
                spoofIfaceDispose
            )
            // TypeDef 3: spoofed System.IDisposable
            let spoofIDispDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("IDisposable"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                spoofIfaceDispose
            )
            // TypeDef 4: N5144.ExplicitSpoofDisposable
            let explicitImplDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("ExplicitSpoofDisposable"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                explicitSpoofDispose
            )
            let _ = mb.AddInterfaceImplementation(explicitImplDef, spoofIDispDef)
            let _ = mb.AddMethodImplementation(explicitImplDef, explicitSpoofDispose, spoofIfaceDispose)

            // TypeDef 5: N5144.RefPatternResource (ref struct)
            let refResDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Sealed | TypeAttributes.SequentialLayout,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("RefPatternResource"),
                valueTypeRef,
                MetadataTokens.FieldDefinitionHandle(1),
                refDispose
            )
            let emptyAttrBlob = BlobBuilder()
            emptyAttrBlob.WriteUInt16(0x0001)
            emptyAttrBlob.WriteUInt16(0)
            let emptyAttrHandle = mb.GetOrAddBlob(emptyAttrBlob)
            let _ = mb.AddCustomAttribute(refResDef, byRefCtorRef, emptyAttrHandle)

            // TypeDef 6: N5144.SpoofValueTaskResource (ref struct)
            let spoofResDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Sealed | TypeAttributes.SequentialLayout,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("SpoofValueTaskResource"),
                valueTypeRef,
                MetadataTokens.FieldDefinitionHandle(1),
                spoofVtDisposeAsync
            )
            let _ = mb.AddCustomAttribute(spoofResDef, byRefCtorRef, emptyAttrHandle)
            return SerializePe(mb)
        }

        private func BuildExternalDisposableStructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, _) = InitBuilder(assemblyName)
            let valueTypeRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("ValueType")
            )
            let idispRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("IDisposable")
            )
            let iasyncDispRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("IAsyncDisposable")
            )
            let coreVtRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Threading.Tasks"),
                mb.GetOrAddString("ValueTask")
            )
            let voidSig = BlobBuilder()
            BlobEncoder(voidSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let vtSig = BlobBuilder()
            BlobEncoder(vtSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Type(coreVtRef, isValueType: true),
                (p ParametersEncoder) -> { }
            )
            let dispMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Final | MethodAttributes.Virtual |
                MethodAttributes.HideBySig | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Dispose"),
                mb.GetOrAddBlob(voidSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let _ = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Final | MethodAttributes.Virtual |
                MethodAttributes.HideBySig | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("DisposeAsync"),
                mb.GetOrAddBlob(vtSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let structDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Sealed | TypeAttributes.SequentialLayout,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("ExternalDisposableStruct"),
                valueTypeRef,
                MetadataTokens.FieldDefinitionHandle(1),
                dispMethod
            )
            let _ = mb.AddInterfaceImplementation(structDef, idispRef)
            let _ = mb.AddInterfaceImplementation(structDef, iasyncDispRef)
            return SerializePe(mb)
        }

        private func BuildOrdinaryAndSpoofedDisposableInterfacesImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, _) = InitBuilder(assemblyName)
            let coreVtRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Threading.Tasks"),
                mb.GetOrAddString("ValueTask")
            )
            let voidSig = BlobBuilder()
            BlobEncoder(voidSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let voidSigBlob = mb.GetOrAddBlob(voidSig)
            let vtSig = BlobBuilder()
            BlobEncoder(vtSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Type(coreVtRef, isValueType: true),
                (p ParametersEncoder) -> { }
            )
            let vtSigBlob = mb.GetOrAddBlob(vtSig)

            // TypeDef 2: N5144.IResource (Dispose + DisposeAsync)
            let resDispose = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual |
                MethodAttributes.HideBySig | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Dispose"),
                voidSigBlob,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let _ = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual |
                MethodAttributes.HideBySig | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("DisposeAsync"),
                vtSigBlob,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            // TypeDef 3: N5144.IDerivedResource (0 own methods, extends IResource)
            // TypeDef 4: spoofed System.IDisposable (Dispose)
            let spoofDispose = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual |
                MethodAttributes.HideBySig | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Dispose"),
                voidSigBlob,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            // TypeDef 5: spoofed System.IAsyncDisposable (DisposeAsync)
            let spoofDisposeAsync = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual |
                MethodAttributes.HideBySig | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("DisposeAsync"),
                vtSigBlob,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            // TypeDef 6: N5144.IDerivedFromSpoof (0 own methods, extends spoofed System.IDisposable)

            let iResourceDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IResource"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                resDispose
            )
            let iDerivedDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IDerivedResource"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                spoofDispose
            )
            let _ = mb.AddInterfaceImplementation(iDerivedDef, iResourceDef)

            let spoofIDispDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("IDisposable"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                spoofDispose
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("IAsyncDisposable"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                spoofDisposeAsync
            )
            let derivedFromSpoofDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IDerivedFromSpoof"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(5)
            )
            let _ = mb.AddInterfaceImplementation(derivedFromSpoofDef, spoofIDispDef)
            return SerializePe(mb)
        }

        private func CreateStatementBinderForTests(resolver ReferenceResolver) StatementBinder {
            let rootScope = BoundScope(nil, resolver)
            let binder = GSharpBinder(rootScope, function: nil)
            let field = typeof(GSharpBinder).GetField("statements", BindingFlags.Instance | BindingFlags.NonPublic)!!
            return cast[StatementBinder](field.GetValue(binder)!!)
        }

        private func BuildRecursiveValueStructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let valueTypeRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("ValueType")
            )
            let immRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Collections.Immutable"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let immArrayRef = mb.AddTypeReference(
                immRef,
                mb.GetOrAddString("System.Collections.Immutable"),
                mb.GetOrAddString("ImmutableArray`1")
            )

            // TypeDef 2: N5144.Target (class)
            // TypeDef 3: N5144.Node (struct { ImmutableArray<Node> Children; })
            // TypeDef 4: N5144.DualHolder (struct { ImmutableArray<int32> First; ImmutableArray<Target> Second; })
            let targetHandle = MetadataTokens.TypeDefinitionHandle(2)
            let nodeHandle = MetadataTokens.TypeDefinitionHandle(3)

            let childrenFieldSig = BlobBuilder()
            let chEnc = BlobEncoder(childrenFieldSig)
                .FieldSignature()
                .GenericInstantiation(immArrayRef, 1, isValueType: true)
            chEnc.AddArgument().Type(nodeHandle, isValueType: true)
            let childrenField = mb.AddFieldDefinition(
                FieldAttributes.Public,
                mb.GetOrAddString("Children"),
                mb.GetOrAddBlob(childrenFieldSig)
            )

            let firstFieldSig = BlobBuilder()
            let fEnc = BlobEncoder(firstFieldSig)
                .FieldSignature()
                .GenericInstantiation(immArrayRef, 1, isValueType: true)
            fEnc.AddArgument().Int32()
            let firstField = mb.AddFieldDefinition(
                FieldAttributes.Public,
                mb.GetOrAddString("First"),
                mb.GetOrAddBlob(firstFieldSig)
            )

            let secondFieldSig = BlobBuilder()
            let sEnc = BlobEncoder(secondFieldSig)
                .FieldSignature()
                .GenericInstantiation(immArrayRef, 1, isValueType: true)
            sEnc.AddArgument().Type(targetHandle, isValueType: false)
            let _ = mb.AddFieldDefinition(
                FieldAttributes.Public,
                mb.GetOrAddString("Second"),
                mb.GetOrAddBlob(secondFieldSig)
            )

            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("Target"),
                objRef,
                childrenField,
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Sealed | TypeAttributes.SequentialLayout,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("Node"),
                valueTypeRef,
                childrenField,
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Sealed | TypeAttributes.SequentialLayout,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("DualHolder"),
                valueTypeRef,
                firstField,
                MetadataTokens.MethodDefinitionHandle(1)
            )
            return SerializePe(mb)
        }

        private func BuildInheritedPatternEnumerableInterfaceImage(assemblyName string) []uint8 {
            let (mb, _, objRef) = InitBuilder(assemblyName)
            let enumeratorHandle = MetadataTokens.TypeDefinitionHandle(2)

            let moveNextSig = BlobBuilder()
            BlobEncoder(moveNextSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Boolean(),
                (p ParametersEncoder) -> { }
            )
            let moveNext = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("MoveNext"),
                mb.GetOrAddBlob(moveNextSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let getCurrentSig = BlobBuilder()
            BlobEncoder(getCurrentSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().String(),
                (p ParametersEncoder) -> { }
            )
            let getCurrent = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("get_Current"),
                mb.GetOrAddBlob(getCurrentSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let propSig = BlobBuilder()
            BlobEncoder(propSig).PropertySignature(isInstanceProperty: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().String(),
                (p ParametersEncoder) -> { }
            )
            let currentProp = mb.AddProperty(
                PropertyAttributes.None,
                mb.GetOrAddString("Current"),
                mb.GetOrAddBlob(propSig)
            )
            mb.AddMethodSemantics(currentProp, MethodSemanticsAttributes.Getter, getCurrent)

            let getEnumSig = BlobBuilder()
            BlobEncoder(getEnumSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Type(enumeratorHandle, isValueType: false),
                (p ParametersEncoder) -> { }
            )
            let parentGetEnum = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual |
                MethodAttributes.HideBySig | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("GetEnumerator"),
                mb.GetOrAddBlob(getEnumSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            // TypeDef 2: N5144.StrEnumerator
            let enumDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("StrEnumerator"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                moveNext
            )
            mb.AddPropertyMap(enumDef, currentProp)

            // TypeDef 3: N5144.IParent (declares GetEnumerator)
            let iParentDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IParent"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                parentGetEnum
            )
            // TypeDef 4: N5144.IChild : N5144.IParent (inherits GetEnumerator)
            let iChildDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IChild"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(4)
            )
            let _ = mb.AddInterfaceImplementation(iChildDef, iParentDef)
            return SerializePe(mb)
        }

        private func BuildSpoofedNonGenericIEnumerableImage(assemblyName string) []uint8 {
            let (mb, _, objRef) = InitBuilder(assemblyName)
            let enumeratorHandle = MetadataTokens.TypeDefinitionHandle(2)

            let moveNextSig = BlobBuilder()
            BlobEncoder(moveNextSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Boolean(),
                (p ParametersEncoder) -> { }
            )
            let moveNext = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("MoveNext"),
                mb.GetOrAddBlob(moveNextSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let getCurrentSig = BlobBuilder()
            BlobEncoder(getCurrentSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Object(),
                (p ParametersEncoder) -> { }
            )
            let getCurrent = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("get_Current"),
                mb.GetOrAddBlob(getCurrentSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let propSig = BlobBuilder()
            BlobEncoder(propSig).PropertySignature(isInstanceProperty: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Object(),
                (p ParametersEncoder) -> { }
            )
            let currentProp = mb.AddProperty(
                PropertyAttributes.None,
                mb.GetOrAddString("Current"),
                mb.GetOrAddBlob(propSig)
            )
            mb.AddMethodSemantics(currentProp, MethodSemanticsAttributes.Getter, getCurrent)

            let getEnumSig = BlobBuilder()
            BlobEncoder(getEnumSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Type(enumeratorHandle, isValueType: false),
                (p ParametersEncoder) -> { }
            )
            let spoofGetEnum = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual |
                MethodAttributes.HideBySig | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("GetEnumerator"),
                mb.GetOrAddBlob(getEnumSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            // TypeDef 2: N5144.SpoofEnumerator
            let enumDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("SpoofEnumerator"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                moveNext
            )
            mb.AddPropertyMap(enumDef, currentProp)

            // TypeDef 3: spoofed System.Collections.IEnumerable
            let spoofIEnumDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("System.Collections"),
                mb.GetOrAddString("IEnumerable"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                spoofGetEnum
            )
            // TypeDef 4: N5144.ISpoofDerived : spoofed System.Collections.IEnumerable
            let spoofDerivedDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("ISpoofDerived"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(4)
            )
            let _ = mb.AddInterfaceImplementation(spoofDerivedDef, spoofIEnumDef)
            return SerializePe(mb)
        }

        private func BuildMultiDeconstructImage(assemblyName string) []uint8 {
            let (mb, _, objRef) = InitBuilder(assemblyName)
            let p1 = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("x"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("y"), 2)
            let p3 = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("gx"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("gy"), 2)
            let p5 = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("sx"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("sy"), 2)

            // Overload 1 (FIRST in table): public int Deconstruct(out int x, out int y) — non-void!
            let intRetSig = BlobBuilder()
            BlobEncoder(intRetSig).MethodSignature(isInstanceMethod: true).Parameters(
                2,
                (r ReturnTypeEncoder) -> r.Type().Int32(),
                (p ParametersEncoder) -> {
                    p.AddParameter().Type(isByRef: true).Int32()
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let mIntRet = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(intRetSig),
                -1,
                p1
            )

            // Overload 2 (SECOND in table): public void Deconstruct<T>(out int x, out int y) — generic!
            let genSig = BlobBuilder()
            BlobEncoder(genSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: true).Parameters(
                2,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    p.AddParameter().Type(isByRef: true).Int32()
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let mGeneric = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(genSig),
                -1,
                p3
            )
            let _ = mb.AddGenericParameter(mGeneric, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)

            // Overload 3 (THIRD in table): public void Deconstruct(out string x, out string y) — valid target!
            let voidStrSig = BlobBuilder()
            BlobEncoder(voidStrSig).MethodSignature(isInstanceMethod: true).Parameters(
                2,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    p.AddParameter().Type(isByRef: true).String()
                    p.AddParameter().Type(isByRef: true).String()
                }
            )
            let _ = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(voidStrSig),
                -1,
                p5
            )

            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("MultiPair"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                mIntRet
            )
            return SerializePe(mb)
        }

        /// Builds an assembly that needs the types `Absent.Base` and `Absent.IFace` of an assembly that no test supplies:
        /// `Orphan` derives from the class, `WithMissingInterface` implements the interface, and `WithMissingArgument`
        /// derives from `Box[Absent.Base]`.
        private func BuildMissingReferencesImage(assemblyName string) []uint8 {
            let (mb, _, objRef) = InitBuilder(assemblyName)
            let missingRef = mb.AddAssemblyReference(
                mb.GetOrAddString("Missing5144"),
                Version(1, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let absent = mb.GetOrAddString("Absent")
            let baseRef = mb.AddTypeReference(missingRef, absent, mb.GetOrAddString("Base"))
            let AddClass = (name string, parent EntityHandle) -> mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString(name),
                parent,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = AddClass("Orphan", baseRef)
            let _ = mb.AddInterfaceImplementation(
                AddClass("WithMissingInterface", objRef),
                mb.AddTypeReference(missingRef, absent, mb.GetOrAddString("IFace"))
            )
            let box = AddClass("Box`1", objRef)
            let _ = mb.AddGenericParameter(box, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let boxOfMissing = BlobBuilder()
            let arguments = BlobEncoder(boxOfMissing)
                .TypeSpecificationSignature()
                .GenericInstantiation(box, 1, isValueType: false)
            arguments.AddArgument().Type(baseRef, isValueType: false)
            let _ = AddClass("WithMissingArgument", mb.AddTypeSpecification(mb.GetOrAddBlob(boxOfMissing)))
            return SerializePe(mb)
        }

        private func BuildDeepExceptionHierarchyImage(assemblyName string, depth int32) []uint8 {
            let (mb, runtimeRef, _) = InitBuilder(assemblyName)
            let exRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Exception"))
            var parentHandle EntityHandle = exRef
            for var i = 0; i < depth; i++ {
                parentHandle = mb.AddTypeDefinition(
                    TypeAttributes.Public | TypeAttributes.Class,
                    mb.GetOrAddString("N5144"),
                    mb.GetOrAddString("E$i"),
                    parentHandle,
                    MetadataTokens.FieldDefinitionHandle(1),
                    MetadataTokens.MethodDefinitionHandle(1)
                )
            }
            return SerializePe(mb)
        }

        private func BuildExtensionDeconstructNullableOutImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let boxHandle = MetadataTokens.TypeDefinitionHandle(2)

            // Parameter rows for Deconstruct<T>(this Box<T> receiver, out T? value, out int count)
            let recvParam = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("receiver"), 1)
            let valParam = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("value"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)
            AddNullable2Attribute(mb, runtimeRef, valParam)

            let extSig = BlobBuilder()
            BlobEncoder(extSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(boxHandle, 1, isValueType: false)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let extDecon = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(extSig),
                -1,
                recvParam
            )
            let _ = mb.AddGenericParameter(extDecon, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)

            // TypeDef 2: N5144.Box`1
            let boxDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("Box`1"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                extDecon
            )
            let _ = mb.AddGenericParameter(boxDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)

            // TypeDef 3: N5144.BoxExtensions
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("BoxExtensions"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                extDecon
            )
            return SerializePe(mb)
        }

        private func BuildEnumerableExtensionDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let ienumRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let voidCtorSig = BlobBuilder()
            BlobEncoder(voidCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(
                extAttrRef,
                mb.GetOrAddString(".ctor"),
                mb.GetOrAddBlob(voidCtorSig)
            )
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let recvParam = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("items"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            let sig = BlobBuilder()
            BlobEncoder(sig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(ienumRef, 1, isValueType: false)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let extDecon = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(sig),
                -1,
                recvParam
            )
            let _ = mb.AddGenericParameter(extDecon, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddCustomAttribute(extDecon, extAttrCtor, emptyBlobHandle)

            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("EnumerableDeconstructExtensions"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                extDecon
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            return SerializePe(mb)
        }

        private func BuildInternalDeconstructImage(assemblyName string) []uint8 {
            let (mb, _, objRef) = InitBuilder(assemblyName)
            let p1 = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("item"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 2)

            let sig = BlobBuilder()
            BlobEncoder(sig).MethodSignature(isInstanceMethod: true).Parameters(
                2,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    p.AddParameter().Type(isByRef: true).GenericTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let internalDecon = mb.AddMethodDefinition(
                MethodAttributes.Assembly | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(sig),
                -1,
                p1
            )
            let pairDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("InternalPair`1"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                internalDecon
            )
            let _ = mb.AddGenericParameter(pairDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            return SerializePe(mb)
        }

        private func BuildInheritedInterfaceDeconstructImage(assemblyName string) []uint8 {
            let (mb, _, _) = InitBuilder(assemblyName)
            let p1 = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("item"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 2)

            let sig = BlobBuilder()
            BlobEncoder(sig).MethodSignature(isInstanceMethod: true).Parameters(
                2,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    p.AddParameter().Type(isByRef: true).GenericTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let parentDecon = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual |
                MethodAttributes.HideBySig | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(sig),
                -1,
                p1
            )
            let iParentDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IParent`1"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                parentDecon
            )
            let _ = mb.AddGenericParameter(iParentDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)

            let iChildDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IChild`1"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(2)
            )
            let _ = mb.AddGenericParameter(iChildDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)

            let specBlob = BlobBuilder()
            let specEnc = BlobEncoder(specBlob)
                .TypeSpecificationSignature()
                .GenericInstantiation(iParentDef, 1, isValueType: false)
            specEnc.AddArgument().GenericTypeParameter(0)
            let parentSpec = mb.AddTypeSpecification(mb.GetOrAddBlob(specBlob))
            let _ = mb.AddInterfaceImplementation(iChildDef, parentSpec)
            return SerializePe(mb)
        }

        private func BuildNestedExtensionDeconstructImage(assemblyName string) []uint8 {
            let (mb, _, objRef) = InitBuilder(assemblyName)
            let collectionsRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Collections"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let listRef = mb.AddTypeReference(
                collectionsRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("List`1")
            )
            let pairHandle = MetadataTokens.TypeDefinitionHandle(2)

            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("pair"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("second"), 3)
            let p4 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("pair"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("second"), 3)

            // Deconstruct<T, U>(this Pair<T, List<U>> pair, out T first, out U second)
            let nestedSig = BlobBuilder()
            BlobEncoder(nestedSig).MethodSignature(genericParameterCount: 2, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let pg = p.AddParameter().Type().GenericInstantiation(pairHandle, 2, isValueType: false)
                    pg.AddArgument().GenericMethodTypeParameter(0)
                    let lg = pg.AddArgument().GenericInstantiation(listRef, 1, isValueType: false)
                    lg.AddArgument().GenericMethodTypeParameter(1)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(1)
                }
            )
            let nestedDecon = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(nestedSig),
                -1,
                p1
            )

            // IncompleteDeconstruct<T, U>(this Pair<T, int32> pair, out T first, out U second) — U never bound!
            let incSig = BlobBuilder()
            BlobEncoder(incSig).MethodSignature(genericParameterCount: 2, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let pg = p.AddParameter().Type().GenericInstantiation(pairHandle, 2, isValueType: false)
                    pg.AddArgument().GenericMethodTypeParameter(0)
                    pg.AddArgument().Int32()
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(1)
                }
            )
            let incDecon = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("IncompleteDeconstruct"),
                mb.GetOrAddBlob(incSig),
                -1,
                p4
            )

            // TypeDef 2: N5144.Pair`2
            let pairDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("Pair`2"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                nestedDecon
            )
            // TypeDef 3: N5144.PairExtensions
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("PairExtensions"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                nestedDecon
            )

            // Add GenericParam rows in ECMA-335 sorted TypeOrMethodDef coded-index order:
            // MethodDef(1) = 3, TypeDef(2) = 4, MethodDef(2) = 5.
            let _ = mb.AddGenericParameter(nestedDecon, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddGenericParameter(nestedDecon, GenericParameterAttributes.None, mb.GetOrAddString("U"), 1)
            let _ = mb.AddGenericParameter(pairDef, GenericParameterAttributes.None, mb.GetOrAddString("T1"), 0)
            let _ = mb.AddGenericParameter(pairDef, GenericParameterAttributes.None, mb.GetOrAddString("T2"), 1)
            let _ = mb.AddGenericParameter(incDecon, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddGenericParameter(incDecon, GenericParameterAttributes.None, mb.GetOrAddString("U"), 1)
            return SerializePe(mb)
        }

        private func BuildEnumerableAndRepeatedExtensionDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let collectionsRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Collections"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let ienumRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )
            let dictRef = mb.AddTypeReference(
                collectionsRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("Dictionary`2")
            )

            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("items"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)
            let p4 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("dict"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("key"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("val"), 3)

            // Deconstruct<T>(this IEnumerable<T> items, out T first, out int count)
            let seqSig = BlobBuilder()
            BlobEncoder(seqSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(ienumRef, 1, isValueType: false)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let seqDecon = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(seqSig),
                -1,
                p1
            )

            // DeconstructRepeated<T>(this Dictionary<T, T> dict, out T key, out T val)
            let repSig = BlobBuilder()
            BlobEncoder(repSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(dictRef, 2, isValueType: false)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                }
            )
            let repDecon = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("DeconstructRepeated"),
                mb.GetOrAddBlob(repSig),
                -1,
                p4
            )

            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("NullPreserveExtensions"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                seqDecon
            )
            let _ = mb.AddGenericParameter(seqDecon, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddGenericParameter(repDecon, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            return SerializePe(mb)
        }

        private func AddExtensionAttributeCtor(mb MetadataBuilder, runtimeRef AssemblyReferenceHandle)(
            MemberReferenceHandle,
            BlobHandle
        ) {
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let voidCtorSig = BlobBuilder()
            BlobEncoder(voidCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(
                extAttrRef,
                mb.GetOrAddString(".ctor"),
                mb.GetOrAddBlob(voidCtorSig)
            )
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)
            return (extAttrCtor, emptyBlobHandle)
        }

        private func AddNullableContext1Attribute(
            mb MetadataBuilder,
            runtimeRef AssemblyReferenceHandle,
            target EntityHandle
        ) {
            let ctxAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ctorSig = BlobBuilder()
            BlobEncoder(ctorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ctorRef = mb.AddMemberReference(ctxAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ctorSig))
            let blob = BlobBuilder()
            blob.WriteUInt16(0x0001)
            blob.WriteByte(1)
            blob.WriteUInt16(0)
            let _ = mb.AddCustomAttribute(target, ctorRef, mb.GetOrAddBlob(blob))
        }

        private func BuildClassConstrainedExtensionDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let (extAttrCtor, emptyBlobHandle) = AddExtensionAttributeCtor(mb, runtimeRef)
            let ienumRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )

            let recvParam = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("xs"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            let sig = BlobBuilder()
            BlobEncoder(sig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(ienumRef, 1, isValueType: false)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let extDecon = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(sig),
                -1,
                recvParam
            )
            let _ = mb.AddGenericParameter(
                extDecon,
                GenericParameterAttributes.ReferenceTypeConstraint,
                mb.GetOrAddString("T"),
                0
            )
            let _ = mb.AddCustomAttribute(extDecon, extAttrCtor, emptyBlobHandle)

            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("ClassConstrainedExtensions"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                extDecon
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            return SerializePe(mb)
        }

        private func BuildNullableStrictDictExtensionDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let (extAttrCtor, emptyBlobHandle) = AddExtensionAttributeCtor(mb, runtimeRef)
            let collectionsRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Collections"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let dictRef = mb.AddTypeReference(
                collectionsRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("Dictionary`2")
            )

            let recvParam = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("items"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("key"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("value"), 3)

            let sig = BlobBuilder()
            BlobEncoder(sig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(dictRef, 2, isValueType: false)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    g.AddArgument().String()
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).String()
                }
            )
            let extDecon = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(sig),
                -1,
                recvParam
            )
            let _ = mb.AddGenericParameter(extDecon, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddCustomAttribute(extDecon, extAttrCtor, emptyBlobHandle)
            AddNullableContext1Attribute(mb, runtimeRef, extDecon)

            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("StrictDictExtensions"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                extDecon
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            return SerializePe(mb)
        }

        private func BuildExplicitOrdinaryInterfaceDisposeImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let coreVtRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Threading.Tasks"),
                mb.GetOrAddString("ValueTask")
            )
            let voidSig = BlobBuilder()
            BlobEncoder(voidSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let voidBlob = mb.GetOrAddBlob(voidSig)
            let vtSig = BlobBuilder()
            BlobEncoder(vtSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Type(coreVtRef, isValueType: true),
                (p ParametersEncoder) -> { }
            )
            let vtBlob = mb.GetOrAddBlob(vtSig)

            // TypeDef 2: N5144.IExplicitRes (Dispose + DisposeAsync)
            let ifaceDispose = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual |
                MethodAttributes.HideBySig | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Dispose"),
                voidBlob,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let ifaceDisposeAsync = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual |
                MethodAttributes.HideBySig | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("DisposeAsync"),
                vtBlob,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            // TypeDef 3: N5144.ExplicitResImpl (only private explicit implementations)
            let implDispose = mb.AddMethodDefinition(
                MethodAttributes.Private | MethodAttributes.Final | MethodAttributes.Virtual |
                MethodAttributes.HideBySig | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("N5144.IExplicitRes.Dispose"),
                voidBlob,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let implDisposeAsync = mb.AddMethodDefinition(
                MethodAttributes.Private | MethodAttributes.Final | MethodAttributes.Virtual |
                MethodAttributes.HideBySig | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("N5144.IExplicitRes.DisposeAsync"),
                vtBlob,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            // TypeDef 4: spoofed System.IDisposable
            let spoofDispose = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual |
                MethodAttributes.HideBySig | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Dispose"),
                voidBlob,
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            // TypeDef 5: N5144.ExplicitSpoofImpl
            let spoofImplDispose = mb.AddMethodDefinition(
                MethodAttributes.Private | MethodAttributes.Final | MethodAttributes.Virtual |
                MethodAttributes.HideBySig | MethodAttributes.NewSlot,
                MethodImplAttributes.IL,
                mb.GetOrAddString("System.IDisposable.Dispose"),
                voidBlob,
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            let iResDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IExplicitRes"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                ifaceDispose
            )
            let implDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("ExplicitResImpl"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                implDispose
            )
            let _ = mb.AddInterfaceImplementation(implDef, iResDef)
            let _ = mb.AddMethodImplementation(implDef, implDispose, ifaceDispose)
            let _ = mb.AddMethodImplementation(implDef, implDisposeAsync, ifaceDisposeAsync)

            let spoofIDispDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("IDisposable"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                spoofDispose
            )
            let spoofImplDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("ExplicitSpoofImpl"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                spoofImplDispose
            )
            let _ = mb.AddInterfaceImplementation(spoofImplDef, spoofIDispDef)
            let _ = mb.AddMethodImplementation(spoofImplDef, spoofImplDispose, spoofDispose)
            return SerializePe(mb)
        }

        private func BuildDerivedHidingInvalidDisposeImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let coreVtRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Threading.Tasks"),
                mb.GetOrAddString("ValueTask")
            )
            let coreTaskRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Threading.Tasks"),
                mb.GetOrAddString("Task")
            )
            let voidSig = BlobBuilder()
            BlobEncoder(voidSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let intSig = BlobBuilder()
            BlobEncoder(intSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Int32(),
                (p ParametersEncoder) -> { }
            )
            let vtSig = BlobBuilder()
            BlobEncoder(vtSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Type(coreVtRef, isValueType: true),
                (p ParametersEncoder) -> { }
            )
            let taskSig = BlobBuilder()
            BlobEncoder(taskSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Type(coreTaskRef, isValueType: false),
                (p ParametersEncoder) -> { }
            )

            // TypeDef 2: N5144.ValidBase (void Dispose, ValueTask DisposeAsync)
            let baseDispose = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Dispose"),
                mb.GetOrAddBlob(voidSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let _ = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("DisposeAsync"),
                mb.GetOrAddBlob(vtSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            // TypeDef 3: N5144.GoodDerived (0 own methods)
            // TypeDef 4: N5144.BadDerived (int Dispose, Task DisposeAsync)
            let badDispose = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Dispose"),
                mb.GetOrAddBlob(intSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let _ = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("DisposeAsync"),
                mb.GetOrAddBlob(taskSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            let validBaseDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("ValidBase"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                baseDispose
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("GoodDerived"),
                validBaseDef,
                MetadataTokens.FieldDefinitionHandle(1),
                badDispose
            )
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("BadDerived"),
                validBaseDef,
                MetadataTokens.FieldDefinitionHandle(1),
                badDispose
            )
            return SerializePe(mb)
        }

        private func BuildPairRepeatedExtensionDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let (extAttrCtor, emptyBlobHandle) = AddExtensionAttributeCtor(mb, runtimeRef)
            let pairHandle = MetadataTokens.TypeDefinitionHandle(2)

            let recvParam = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("pair"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("value"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            // Deconstruct<T>(this Pair<T, T> pair, out T value, out int count)
            let sig = BlobBuilder()
            BlobEncoder(sig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let pg = p.AddParameter().Type().GenericInstantiation(pairHandle, 2, isValueType: false)
                    pg.AddArgument().GenericMethodTypeParameter(0)
                    pg.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let extDecon = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(sig),
                -1,
                recvParam
            )
            let _ = mb.AddCustomAttribute(extDecon, extAttrCtor, emptyBlobHandle)

            let pairDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("Pair`2"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                extDecon
            )
            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("PairRepeatedExtensions"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                extDecon
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)

            // TypeOrMethodDef sorted order: MethodDef(1) = 3, TypeDef(2) = 4.
            let _ = mb.AddGenericParameter(extDecon, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddGenericParameter(pairDef, GenericParameterAttributes.None, mb.GetOrAddString("T1"), 0)
            let _ = mb.AddGenericParameter(pairDef, GenericParameterAttributes.None, mb.GetOrAddString("T2"), 1)
            return SerializePe(mb)
        }

        private func BuildSiblingGenericStructFieldsImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, _) = InitBuilder(assemblyName)
            let valTypeRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("ValueType")
            )
            let wrapperHandle = MetadataTokens.TypeDefinitionHandle(2)

            // Field 1 (on Wrapper<T>): public T[] Items
            let itemsSig = BlobBuilder()
            BlobEncoder(itemsSig).FieldSignature().SZArray().GenericTypeParameter(0)
            let itemsField = mb.AddFieldDefinition(
                FieldAttributes.Public,
                mb.GetOrAddString("Items"),
                mb.GetOrAddBlob(itemsSig)
            )

            // Field 2 (on Pair): public Wrapper<int> A
            let aSig = BlobBuilder()
            let aGen = BlobEncoder(aSig).FieldSignature().GenericInstantiation(wrapperHandle, 1, isValueType: true)
            aGen.AddArgument().Int32()
            let aField = mb.AddFieldDefinition(FieldAttributes.Public, mb.GetOrAddString("A"), mb.GetOrAddBlob(aSig))

            // Field 3 (on Pair): public Wrapper<string> B
            let bSig = BlobBuilder()
            let bGen = BlobEncoder(bSig).FieldSignature().GenericInstantiation(wrapperHandle, 1, isValueType: true)
            bGen.AddArgument().String()
            let _ = mb.AddFieldDefinition(FieldAttributes.Public, mb.GetOrAddString("B"), mb.GetOrAddBlob(bSig))

            // TypeDef 2: N5144.Wrapper`1 (struct)
            let wrapperDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("Wrapper`1"),
                valTypeRef,
                itemsField,
                MetadataTokens.MethodDefinitionHandle(1)
            )
            // TypeDef 3: N5144.Pair (struct)
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("Pair"),
                valTypeRef,
                aField,
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = mb.AddGenericParameter(wrapperDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            return SerializePe(mb)
        }

        private func BuildInterfaceConstrainedExtensionDeconstructImage(
            assemblyName string,
            constraintNamespace string,
            constraintName string
        ) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let ienumRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )
            let constraintRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString(constraintNamespace),
                mb.GetOrAddString(constraintName)
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("xs"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            let deconSig = BlobBuilder()
            BlobEncoder(deconSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(ienumRef, 1, isValueType: false)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let deconMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(deconSig),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(deconMethod, extAttrCtor, emptyBlobHandle)

            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("ConstrainedDeconExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)

            let gp = mb.AddGenericParameter(deconMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddGenericParameterConstraint(gp, constraintRef)
            return SerializePe(mb)
        }

        private func BuildFakeValueTaskAndAsyncResourceImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let valTypeRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("ValueType")
            )
            let fakeVtHandle = MetadataTokens.TypeDefinitionHandle(2)

            let dispSig = BlobBuilder()
            BlobEncoder(dispSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Type(fakeVtHandle, isValueType: true),
                (p ParametersEncoder) -> { }
            )
            let dispMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("DisposeAsync"),
                mb.GetOrAddBlob(dispSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            // TypeDef 2: unsigned spoof System.Threading.Tasks.ValueTask
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                mb.GetOrAddString("System.Threading.Tasks"),
                mb.GetOrAddString("ValueTask"),
                valTypeRef,
                MetadataTokens.FieldDefinitionHandle(1),
                dispMethod
            )
            // TypeDef 3: N5144.FakeAsyncResource with DisposeAsync() returning the fake ValueTask
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("FakeAsyncResource"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                dispMethod
            )
            return SerializePe(mb)
        }

        private func BuildAsyncInterfacesBackportImage(assemblyName string, signedWithContractsKey bool) []uint8 {
            let mb = MetadataBuilder()
            mb.AddModule(
                0,
                mb.GetOrAddString("$assemblyName.dll"),
                mb.GetOrAddGuid(Guid.NewGuid()),
                default(GuidHandle),
                default(GuidHandle)
            )
            let publicKeyBlob = if signedWithContractsKey {
                mb.GetOrAddBlob(
                    Convert.FromHexString(
                        "00240000048000009400000006020000002400005253413100040000010001004b86c4cb78549b34bab61a3b1800e23bfeb5b3ec390074041536a7e3cbd97f5f04cf0f857155a8928eaa29ebfd11cfbbad3ba70efea7bda3226c6a8d370a4cd303f714486b6ebc225985a638471e6ef571cc92a4613c00b8fa65d61ccee0cbe5f36330c9a01f4183559f1bef24cc2917c6d913e3a541333a1d05d9bed22b38cb"
                    )
                )
            } else {
                default(BlobHandle)
            }
            let asmFlags = if signedWithContractsKey { AssemblyFlags.PublicKey } else { default(AssemblyFlags) }
            mb.AddAssembly(
                mb.GetOrAddString(assemblyName),
                Version(10, 0, 0, 0),
                default(StringHandle),
                publicKeyBlob,
                asmFlags,
                AssemblyHashAlgorithm.Sha1
            )
            let _ = mb.AddTypeDefinition(
                default(TypeAttributes),
                default(StringHandle),
                mb.GetOrAddString("<Module>"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let runtimeRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Runtime"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let objRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Object"))
            let vtRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Threading.Tasks"),
                mb.GetOrAddString("ValueTask")
            )

            let dispSig = BlobBuilder()
            BlobEncoder(dispSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Type(vtRef, isValueType: true),
                (p ParametersEncoder) -> { }
            )
            let dispMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual | MethodAttributes.NewSlot | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("DisposeAsync"),
                mb.GetOrAddBlob(dispSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            // TypeDef 2: System.IAsyncDisposable
            let asyncDispDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("IAsyncDisposable"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                dispMethod
            )
            // TypeDef 3: System.Collections.Generic.IAsyncEnumerable`1
            let asyncEnumDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IAsyncEnumerable`1"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(2)
            )
            // TypeDef 4: System.Collections.Generic.IAsyncEnumerator`1
            let asyncEnumrDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IAsyncEnumerator`1"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(2)
            )
            // TypeDef 5: N5144.BackportAsyncResource : System.IAsyncDisposable
            let resDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("BackportAsyncResource"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(2)
            )
            let _ = mb.AddInterfaceImplementation(resDef, asyncDispDef)
            let _ = mb.AddGenericParameter(
                asyncEnumDef,
                GenericParameterAttributes.Covariant,
                mb.GetOrAddString("T"),
                0
            )
            let _ = mb.AddGenericParameter(
                asyncEnumrDef,
                GenericParameterAttributes.Covariant,
                mb.GetOrAddString("T"),
                0
            )
            return SerializePe(mb)
        }

        private func BuildNullableStrictEnumerableStringDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let ienumRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            // [NullableContext(1)] on the static extension class so IEnumerable<string> and out string are non-null.
            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("xs"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            // Non-generic: Deconstruct(this IEnumerable<string> xs, out string first, out int count)
            let deconSig = BlobBuilder()
            BlobEncoder(deconSig).MethodSignature(isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(ienumRef, 1, isValueType: false)
                    g.AddArgument().String()
                    p.AddParameter().Type(isByRef: true).String()
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let deconMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(deconSig),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(deconMethod, extAttrCtor, emptyBlobHandle)

            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("StrictEnumStringExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(extClass, ncCtor, ncBlobHandle)
            return SerializePe(mb)
        }

        private func BuildGenericEnumerableExtensionDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let ienumRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("items"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            let deconSig = BlobBuilder()
            BlobEncoder(deconSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(ienumRef, 1, isValueType: false)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let deconMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(deconSig),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(deconMethod, extAttrCtor, emptyBlobHandle)

            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("GenericEnumDeconExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddGenericParameter(deconMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            return SerializePe(mb)
        }

        private func BuildNullableIListStringConstrainedExtensionDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let ienumRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )
            let ilistRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IList`1")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("xs"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            // Deconstruct<T>(this IEnumerable<T> xs, out string first, out int count) where T : IList<string>
            let deconSig = BlobBuilder()
            BlobEncoder(deconSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(ienumRef, 1, isValueType: false)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).String()
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let deconMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(deconSig),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(deconMethod, extAttrCtor, emptyBlobHandle)

            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IListStringConstraintExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(extClass, ncCtor, ncBlobHandle)

            let ilistStrBlob = BlobBuilder()
            let ilistStrEnc = BlobEncoder(ilistStrBlob)
                .TypeSpecificationSignature()
                .GenericInstantiation(ilistRef, 1, isValueType: false)
            ilistStrEnc.AddArgument().String()
            let ilistStrSpec = mb.AddTypeSpecification(mb.GetOrAddBlob(ilistStrBlob))

            let gp = mb.AddGenericParameter(deconMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddGenericParameterConstraint(gp, ilistStrSpec)
            return SerializePe(mb)
        }

        private func BuildAnnotatedRowsAndChildInterfaceDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let collectionsRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Collections"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let listRef = mb.AddTypeReference(
                collectionsRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("List`1")
            )
            let ienumRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )
            let nullableAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableAttribute")
            )
            let nullableArrCtorSig = BlobBuilder()
            BlobEncoder(nullableArrCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().SZArray().Byte()
                )
            let nullableArrCtor = mb.AddMemberReference(
                nullableAttrRef,
                mb.GetOrAddString(".ctor"),
                mb.GetOrAddBlob(nullableArrCtorSig)
            )
            // [Nullable(new byte[] { 0, 2 })] -> outer base/interface oblivious, first type argument nullable (string?)
            let flags02Blob = BlobBuilder()
            flags02Blob.WriteUInt16(0x0001)
            flags02Blob.WriteUInt32(2)
            flags02Blob.WriteByte(0)
            flags02Blob.WriteByte(2)
            flags02Blob.WriteUInt16(0)
            let flags02Handle = mb.GetOrAddBlob(flags02Blob)

            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            // Parameters for Method 1 (IParent<U>.Deconstruct) and Method 2 (RowsDeconExt.Deconstruct<U>)
            let p1 = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("value"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 2)
            let p3 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("items"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            // MethodDef 1 (on IParent<U>): void Deconstruct(out U value, out int count)
            let parentDeconSig = BlobBuilder()
            BlobEncoder(parentDeconSig).MethodSignature(isInstanceMethod: true).Parameters(
                2,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    p.AddParameter().Type(isByRef: true).GenericTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let parentDecon = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual | MethodAttributes.NewSlot | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(parentDeconSig),
                -1,
                p1
            )

            // MethodDef 2 (on RowsDeconExt): static void Deconstruct<U>(this IEnumerable<U> items, out U first, out int count)
            let extDeconSig = BlobBuilder()
            BlobEncoder(extDeconSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(ienumRef, 1, isValueType: false)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let extDecon = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(extDeconSig),
                -1,
                p3
            )
            let _ = mb.AddCustomAttribute(extDecon, extAttrCtor, emptyBlobHandle)

            // Base TypeSpec: List<string>
            let listStrBlob = BlobBuilder()
            let listStrEnc = BlobEncoder(listStrBlob)
                .TypeSpecificationSignature()
                .GenericInstantiation(listRef, 1, isValueType: false)
            listStrEnc.AddArgument().String()
            let listStrSpec = mb.AddTypeSpecification(mb.GetOrAddBlob(listStrBlob))

            // TypeDef 2: N5144.IParent`1
            let iParentDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IParent`1"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                parentDecon
            )
            let _ = mb.AddCustomAttribute(iParentDef, ncCtor, ncBlobHandle)

            // TypeDef 3: N5144.IChild`1 : IParent<string?>
            let iChildDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IChild`1"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                extDecon
            )
            let parentStrBlob = BlobBuilder()
            let parentStrEnc = BlobEncoder(parentStrBlob)
                .TypeSpecificationSignature()
                .GenericInstantiation(iParentDef, 1, isValueType: false)
            parentStrEnc.AddArgument().String()
            let parentStrSpec = mb.AddTypeSpecification(mb.GetOrAddBlob(parentStrBlob))
            let implHandle = mb.AddInterfaceImplementation(iChildDef, parentStrSpec)
            let _ = mb.AddCustomAttribute(implHandle, nullableArrCtor, flags02Handle)

            // TypeDef 4: N5144.Rows`1 : List<string?>
            let rowsDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("Rows`1"),
                listStrSpec,
                MetadataTokens.FieldDefinitionHandle(1),
                extDecon
            )
            let _ = mb.AddCustomAttribute(rowsDef, nullableArrCtor, flags02Handle)

            // TypeDef 5: N5144.RowsDeconExt
            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("RowsDeconExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                extDecon
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(extClass, ncCtor, ncBlobHandle)

            // Add GenericParam rows in sorted TypeOrMethodDef coded-index order:
            // TypeDef(2)=4, MethodDef(2)=5, TypeDef(3)=6, TypeDef(4)=8.
            let _ = mb.AddGenericParameter(iParentDef, GenericParameterAttributes.None, mb.GetOrAddString("U"), 0)
            let _ = mb.AddGenericParameter(extDecon, GenericParameterAttributes.None, mb.GetOrAddString("U"), 0)
            let _ = mb.AddGenericParameter(iChildDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddGenericParameter(rowsDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            return SerializePe(mb)
        }

        private func BuildGenericInterfaceResourceImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let vtRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Threading.Tasks"),
                mb.GetOrAddString("ValueTask")
            )

            // Methods on IResource<T>: void Dispose(); ValueTask DisposeAsync();
            let dispSig = BlobBuilder()
            BlobEncoder(dispSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let dispMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual | MethodAttributes.NewSlot | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Dispose"),
                mb.GetOrAddBlob(dispSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let dispAsyncSig = BlobBuilder()
            BlobEncoder(dispAsyncSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Type(vtRef, isValueType: true),
                (p ParametersEncoder) -> { }
            )
            let _ = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual | MethodAttributes.NewSlot | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("DisposeAsync"),
                mb.GetOrAddBlob(dispAsyncSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            // TypeDef 2: N5144.IResource`1 (invariant)
            let iresDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IResource`1"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                dispMethod
            )
            // TypeDef 3: N5144.ResourceImpl`1 : IResource<T> (explicit interface methods only, no public Dispose)
            let implDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("ResourceImpl`1"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(3)
            )
            let iresSpecBlob = BlobBuilder()
            let iresSpecEnc = BlobEncoder(iresSpecBlob)
                .TypeSpecificationSignature()
                .GenericInstantiation(iresDef, 1, isValueType: false)
            iresSpecEnc.AddArgument().GenericTypeParameter(0)
            let iresSpec = mb.AddTypeSpecification(mb.GetOrAddBlob(iresSpecBlob))
            let _ = mb.AddInterfaceImplementation(implDef, iresSpec)

            let _ = mb.AddGenericParameter(iresDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddGenericParameter(implDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            return SerializePe(mb)
        }

        private func BuildInheritedNullableCollectionsImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let collectionsRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Collections"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let listRef = mb.AddTypeReference(
                collectionsRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("List`1")
            )
            let dictRef = mb.AddTypeReference(
                collectionsRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("Dictionary`2")
            )
            let iasyncEnumRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IAsyncEnumerable`1")
            )
            let nullableAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableAttribute")
            )
            let nullableArrCtorSig = BlobBuilder()
            BlobEncoder(nullableArrCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().SZArray().Byte()
                )
            let nullableArrCtor = mb.AddMemberReference(
                nullableAttrRef,
                mb.GetOrAddString(".ctor"),
                mb.GetOrAddBlob(nullableArrCtorSig)
            )
            let flags02 = BlobBuilder()
            flags02.WriteUInt16(0x0001)
            flags02.WriteUInt32(2)
            flags02.WriteByte(0)
            flags02.WriteByte(2)
            flags02.WriteUInt16(0)
            let flags02Handle = mb.GetOrAddBlob(flags02)

            let flags012 = BlobBuilder()
            flags012.WriteUInt16(0x0001)
            flags012.WriteUInt32(3)
            flags012.WriteByte(0)
            flags012.WriteByte(1)
            flags012.WriteByte(2)
            flags012.WriteUInt16(0)
            let flags012Handle = mb.GetOrAddBlob(flags012)

            // List<string>
            let listStrBlob = BlobBuilder()
            BlobEncoder(listStrBlob)
                .TypeSpecificationSignature()
                .GenericInstantiation(listRef, 1, isValueType: false)
                .AddArgument()
                .String()
            let listStrSpec = mb.AddTypeSpecification(mb.GetOrAddBlob(listStrBlob))

            // Dictionary<string, string>
            let dictStrBlob = BlobBuilder()
            let dictStrEnc = BlobEncoder(dictStrBlob)
                .TypeSpecificationSignature()
                .GenericInstantiation(dictRef, 2, isValueType: false)
            dictStrEnc.AddArgument().String()
            dictStrEnc.AddArgument().String()
            let dictStrSpec = mb.AddTypeSpecification(mb.GetOrAddBlob(dictStrBlob))

            // IAsyncEnumerable<string>
            let asyncStrBlob = BlobBuilder()
            BlobEncoder(asyncStrBlob)
                .TypeSpecificationSignature()
                .GenericInstantiation(iasyncEnumRef, 1, isValueType: false)
                .AddArgument()
                .String()
            let asyncStrSpec = mb.AddTypeSpecification(mb.GetOrAddBlob(asyncStrBlob))

            // TypeDef 2: N5144.Rows`1 : List<string?>
            let rowsDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("Rows`1"),
                listStrSpec,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = mb.AddCustomAttribute(rowsDef, nullableArrCtor, flags02Handle)

            // TypeDef 3: N5144.Lookup`1 : Dictionary<string, string?>
            let lookupDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("Lookup`1"),
                dictStrSpec,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let _ = mb.AddCustomAttribute(lookupDef, nullableArrCtor, flags012Handle)

            // TypeDef 4: N5144.AsyncRows`1 : IAsyncEnumerable<string?>
            let asyncRowsDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("AsyncRows`1"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let asyncImpl = mb.AddInterfaceImplementation(asyncRowsDef, asyncStrSpec)
            let _ = mb.AddCustomAttribute(asyncImpl, nullableArrCtor, flags02Handle)

            let _ = mb.AddGenericParameter(rowsDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddGenericParameter(lookupDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddGenericParameter(asyncRowsDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            return SerializePe(mb)
        }

        private func BuildPatternReturnNullableEnumeratorsImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let valTypeRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("ValueType")
            )
            let vt1Ref = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Threading.Tasks"),
                mb.GetOrAddString("ValueTask`1")
            )
            let nullableAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableAttribute")
            )
            let nullableArrCtorSig = BlobBuilder()
            BlobEncoder(nullableArrCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().SZArray().Byte()
                )
            let nullableArrCtor = mb.AddMemberReference(
                nullableAttrRef,
                mb.GetOrAddString(".ctor"),
                mb.GetOrAddBlob(nullableArrCtorSig)
            )
            let flags02 = BlobBuilder()
            flags02.WriteUInt16(0x0001)
            flags02.WriteUInt32(2)
            flags02.WriteByte(0)
            flags02.WriteByte(2)
            flags02.WriteUInt16(0)
            let flags02Handle = mb.GetOrAddBlob(flags02)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            let syncEnumHandle = MetadataTokens.TypeDefinitionHandle(2)
            let asyncEnumHandle = MetadataTokens.TypeDefinitionHandle(4)

            // Parameter rows:
            // Method 1 (SyncEnumerator.MoveNext): no params
            // Method 2 (SyncEnumerator.get_Current): no params
            // Method 3 (SyncSeq.GetEnumerator): return param (SequenceNumber 0) with [Nullable([0, 2])]
            // Method 4 (AsyncEnumerator.MoveNextAsync): no params
            // Method 5 (AsyncEnumerator.get_Current): no params
            // Method 6 (AsyncSeq.GetAsyncEnumerator): return param (SequenceNumber 0) with [Nullable([0, 2])]
            let syncRetParam = mb.AddParameter(ParameterAttributes.None, default(StringHandle), 0)
            let _ = mb.AddCustomAttribute(syncRetParam, nullableArrCtor, flags02Handle)
            let asyncRetParam = mb.AddParameter(ParameterAttributes.None, default(StringHandle), 0)
            let _ = mb.AddCustomAttribute(asyncRetParam, nullableArrCtor, flags02Handle)

            // SyncEnumerator<T>: MoveNext() -> bool, get_Current() -> !0
            let moveNextSig = BlobBuilder()
            BlobEncoder(moveNextSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Boolean(),
                (p ParametersEncoder) -> { }
            )
            let syncMoveNext = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("MoveNext"),
                mb.GetOrAddBlob(moveNextSig),
                -1,
                syncRetParam
            )
            let getCurSig = BlobBuilder()
            BlobEncoder(getCurSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().GenericTypeParameter(0),
                (p ParametersEncoder) -> { }
            )
            let syncGetCur = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("get_Current"),
                mb.GetOrAddBlob(getCurSig),
                -1,
                syncRetParam
            )
            let curPropSig = BlobBuilder()
            BlobEncoder(curPropSig).PropertySignature(isInstanceProperty: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().GenericTypeParameter(0),
                (p ParametersEncoder) -> { }
            )
            let syncCurProp = mb.AddProperty(
                PropertyAttributes.None,
                mb.GetOrAddString("Current"),
                mb.GetOrAddBlob(curPropSig)
            )
            mb.AddMethodSemantics(syncCurProp, MethodSemanticsAttributes.Getter, syncGetCur)

            // SyncSeq: GetEnumerator() -> SyncEnumerator<string?>
            let getSyncEnumSig = BlobBuilder()
            BlobEncoder(getSyncEnumSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r
                    .Type()
                    .GenericInstantiation(syncEnumHandle, 1, isValueType: true)
                    .AddArgument()
                    .String(),
                (p ParametersEncoder) -> { }
            )
            let getSyncEnum = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("GetEnumerator"),
                mb.GetOrAddBlob(getSyncEnumSig),
                -1,
                syncRetParam
            )

            // AsyncEnumerator<T>: MoveNextAsync() -> ValueTask<bool>, get_Current() -> !0
            let moveNextAsyncSig = BlobBuilder()
            BlobEncoder(moveNextAsyncSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r
                    .Type()
                    .GenericInstantiation(vt1Ref, 1, isValueType: true)
                    .AddArgument()
                    .Boolean(),
                (p ParametersEncoder) -> { }
            )
            let asyncMoveNext = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("MoveNextAsync"),
                mb.GetOrAddBlob(moveNextAsyncSig),
                -1,
                asyncRetParam
            )
            let asyncGetCur = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("get_Current"),
                mb.GetOrAddBlob(getCurSig),
                -1,
                asyncRetParam
            )
            let asyncCurProp = mb.AddProperty(
                PropertyAttributes.None,
                mb.GetOrAddString("Current"),
                mb.GetOrAddBlob(curPropSig)
            )
            mb.AddMethodSemantics(asyncCurProp, MethodSemanticsAttributes.Getter, asyncGetCur)

            // AsyncSeq: GetAsyncEnumerator() -> AsyncEnumerator<string?>
            let getAsyncEnumSig = BlobBuilder()
            BlobEncoder(getAsyncEnumSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r
                    .Type()
                    .GenericInstantiation(asyncEnumHandle, 1, isValueType: true)
                    .AddArgument()
                    .String(),
                (p ParametersEncoder) -> { }
            )
            let getAsyncEnum = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("GetAsyncEnumerator"),
                mb.GetOrAddBlob(getAsyncEnumSig),
                -1,
                asyncRetParam
            )

            // TypeDef 2: N5144.SyncEnumerator`1
            let syncEnumDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("SyncEnumerator`1"),
                valTypeRef,
                MetadataTokens.FieldDefinitionHandle(1),
                syncMoveNext
            )
            mb.AddPropertyMap(syncEnumDef, syncCurProp)
            let _ = mb.AddCustomAttribute(syncEnumDef, ncCtor, ncBlobHandle)

            // TypeDef 3: N5144.SyncSeq
            let syncSeqDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("SyncSeq"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                getSyncEnum
            )
            let _ = mb.AddCustomAttribute(syncSeqDef, ncCtor, ncBlobHandle)

            // TypeDef 4: N5144.AsyncEnumerator`1
            let asyncEnumDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("AsyncEnumerator`1"),
                valTypeRef,
                MetadataTokens.FieldDefinitionHandle(1),
                asyncMoveNext
            )
            mb.AddPropertyMap(asyncEnumDef, asyncCurProp)
            let _ = mb.AddCustomAttribute(asyncEnumDef, ncCtor, ncBlobHandle)

            // TypeDef 5: N5144.AsyncSeq
            let asyncSeqDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("AsyncSeq"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                getAsyncEnum
            )
            let _ = mb.AddCustomAttribute(asyncSeqDef, ncCtor, ncBlobHandle)

            let _ = mb.AddGenericParameter(syncEnumDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddGenericParameter(asyncEnumDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            return SerializePe(mb)
        }

        private func BuildValueAndRefStructGenericResourceImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, _) = InitBuilder(assemblyName)
            let valTypeRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("ValueType")
            )
            let vtRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Threading.Tasks"),
                mb.GetOrAddString("ValueTask")
            )
            let byRefLikeAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("IsByRefLikeAttribute")
            )
            let attrCtorSig = BlobBuilder()
            BlobEncoder(attrCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let byRefLikeCtor = mb.AddMemberReference(
                byRefLikeAttrRef,
                mb.GetOrAddString(".ctor"),
                mb.GetOrAddBlob(attrCtorSig)
            )
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)

            // Methods on IResource<T>: void Dispose(); ValueTask DisposeAsync();
            let dispSig = BlobBuilder()
            BlobEncoder(dispSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let dispMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual | MethodAttributes.NewSlot | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Dispose"),
                mb.GetOrAddBlob(dispSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let dispAsyncSig = BlobBuilder()
            BlobEncoder(dispAsyncSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Type(vtRef, isValueType: true),
                (p ParametersEncoder) -> { }
            )
            let _ = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual | MethodAttributes.NewSlot | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("DisposeAsync"),
                mb.GetOrAddBlob(dispAsyncSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            // TypeDef 2: N5144.IResource`1
            let iresDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IResource`1"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                dispMethod
            )
            // TypeDef 3: N5144.MutableStructResource`1 : IResource<T> (ordinary value struct)
            let valDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("MutableStructResource`1"),
                valTypeRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(3)
            )
            // TypeDef 4: N5144.RefStructResource`1 : IResource<T> (ref struct with IsByRefLikeAttribute)
            let refDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("RefStructResource`1"),
                valTypeRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(3)
            )
            let _ = mb.AddCustomAttribute(refDef, byRefLikeCtor, emptyBlobHandle)

            let iresSpecBlob = BlobBuilder()
            BlobEncoder(iresSpecBlob)
                .TypeSpecificationSignature()
                .GenericInstantiation(iresDef, 1, isValueType: false)
                .AddArgument()
                .GenericTypeParameter(0)
            let iresSpec = mb.AddTypeSpecification(mb.GetOrAddBlob(iresSpecBlob))
            let _ = mb.AddInterfaceImplementation(valDef, iresSpec)
            let _ = mb.AddInterfaceImplementation(refDef, iresSpec)

            let _ = mb.AddGenericParameter(iresDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddGenericParameter(valDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddGenericParameter(refDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            return SerializePe(mb)
        }

        private func BuildFakeDisposableAndAsyncDisposableNamesakeImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, _) = InitBuilder(assemblyName)
            let vtRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Threading.Tasks"),
                mb.GetOrAddString("ValueTask")
            )
            let dispSig = BlobBuilder()
            BlobEncoder(dispSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let dispMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual | MethodAttributes.NewSlot | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Dispose"),
                mb.GetOrAddBlob(dispSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let dispAsyncSig = BlobBuilder()
            BlobEncoder(dispAsyncSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Type(vtRef, isValueType: true),
                (p ParametersEncoder) -> { }
            )
            let dispAsyncMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual | MethodAttributes.NewSlot | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("DisposeAsync"),
                mb.GetOrAddBlob(dispAsyncSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )

            // TypeDef 2: fake System.IDisposable
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("IDisposable"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                dispMethod
            )
            // TypeDef 3: fake System.IAsyncDisposable
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("IAsyncDisposable"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                dispAsyncMethod
            )
            return SerializePe(mb)
        }

        private func BuildNestedCovariantIEnumerableObjectConstraintImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let ienumRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("xs"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            // Deconstruct<U>(this IEnumerable<U> xs, out string first, out int count) where U : IEnumerable<IEnumerable<object>>
            let deconSig = BlobBuilder()
            BlobEncoder(deconSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    p
                        .AddParameter()
                        .Type()
                        .GenericInstantiation(ienumRef, 1, isValueType: false)
                        .AddArgument()
                        .GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).String()
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let deconMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(deconSig),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(deconMethod, extAttrCtor, emptyBlobHandle)

            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("NestedCovariantExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(extClass, ncCtor, ncBlobHandle)

            // TypeSpec: IEnumerable<IEnumerable<object>>
            let nestedBlob = BlobBuilder()
            let outerEnc = BlobEncoder(nestedBlob)
                .TypeSpecificationSignature()
                .GenericInstantiation(ienumRef, 1, isValueType: false)
            let innerEnc = outerEnc.AddArgument().GenericInstantiation(ienumRef, 1, isValueType: false)
            innerEnc.AddArgument().Object()
            let nestedSpec = mb.AddTypeSpecification(mb.GetOrAddBlob(nestedBlob))

            let gp = mb.AddGenericParameter(deconMethod, GenericParameterAttributes.None, mb.GetOrAddString("U"), 0)
            let _ = mb.AddGenericParameterConstraint(gp, nestedSpec)
            return SerializePe(mb)
        }

        private func BuildByRefLikeInterfaceExtensionDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let valTypeRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("ValueType")
            )
            let byRefLikeAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("IsByRefLikeAttribute")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let zeroCtorSig = BlobBuilder()
            BlobEncoder(zeroCtorSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let zeroCtorBlob = mb.GetOrAddBlob(zeroCtorSig)
            let byRefLikeCtor = mb.AddMemberReference(byRefLikeAttrRef, mb.GetOrAddString(".ctor"), zeroCtorBlob)
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), zeroCtorBlob)
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let iresHandle = MetadataTokens.TypeDefinitionHandle(2)
            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("r"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("x"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("y"), 3)

            // Deconstruct(this IResource r, out int x, out int y)
            let deconSig = BlobBuilder()
            BlobEncoder(deconSig).MethodSignature(isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    p.AddParameter().Type().Type(iresHandle, isValueType: false)
                    p.AddParameter().Type(isByRef: true).Int32()
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let deconMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(deconSig),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(deconMethod, extAttrCtor, emptyBlobHandle)

            // TypeDef 2: N5144.IResource
            let iresDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IResource"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            // TypeDef 3: N5144.RefRes : IResource (ref struct)
            let refResDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("RefRes"),
                valTypeRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(refResDef, byRefLikeCtor, emptyBlobHandle)
            let _ = mb.AddInterfaceImplementation(refResDef, iresDef)

            // TypeDef 4: N5144.NormalRes : IResource (ordinary struct)
            let normalResDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("NormalRes"),
                valTypeRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddInterfaceImplementation(normalResDef, iresDef)

            // TypeDef 5: N5144.RefResExt
            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("RefResExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            return SerializePe(mb)
        }

        private func BuildDependentBoundWhereTColonUDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let collectionsRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Collections"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let listRef = mb.AddTypeReference(
                collectionsRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("List`1")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            let nullableAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableAttribute")
            )
            let nullableArrCtorSig = BlobBuilder()
            BlobEncoder(nullableArrCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().SZArray().Byte()
                )
            let nullableArrCtor = mb.AddMemberReference(
                nullableAttrRef,
                mb.GetOrAddString(".ctor"),
                mb.GetOrAddBlob(nullableArrCtorSig)
            )
            let flags02 = BlobBuilder()
            flags02.WriteUInt16(0x0001)
            flags02.WriteUInt32(2)
            flags02.WriteByte(0)
            flags02.WriteByte(2)
            flags02.WriteUInt16(0)
            let flags02Handle = mb.GetOrAddBlob(flags02)

            let pairHandle = MetadataTokens.TypeDefinitionHandle(2)
            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("p"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            // MethodDef 1: Deconstruct<T, U>(this Pair<T, U> p, out string first, out int count) where T : U
            let deconSig = BlobBuilder()
            BlobEncoder(deconSig).MethodSignature(genericParameterCount: 2, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(pairHandle, 2, isValueType: false)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    g.AddArgument().GenericMethodTypeParameter(1)
                    p.AddParameter().Type(isByRef: true).String()
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let deconMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(deconSig),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(deconMethod, extAttrCtor, emptyBlobHandle)

            let listStrBlob = BlobBuilder()
            BlobEncoder(listStrBlob)
                .TypeSpecificationSignature()
                .GenericInstantiation(listRef, 1, isValueType: false)
                .AddArgument()
                .String()
            let listStrSpec = mb.AddTypeSpecification(mb.GetOrAddBlob(listStrBlob))

            // TypeDef 2: N5144.Pair`2
            let pairDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("Pair`2"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            // TypeDef 3: N5144.Rows`1 : List<string?>
            let rowsDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("Rows`1"),
                listStrSpec,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(rowsDef, nullableArrCtor, flags02Handle)

            // TypeDef 4: N5144.DependentBoundExt
            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("DependentBoundExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(extClass, ncCtor, ncBlobHandle)

            // TypeSpec for MVAR(1) (`U`)
            let mvar1Blob = BlobBuilder()
            BlobEncoder(mvar1Blob).TypeSpecificationSignature().GenericMethodTypeParameter(1)
            let mvar1Spec = mb.AddTypeSpecification(mb.GetOrAddBlob(mvar1Blob))

            // Sorted TypeOrMethodDef coded-index order:
            // MethodDef(1)=3, TypeDef(2)=4, TypeDef(3)=6.
            let gpT = mb.AddGenericParameter(deconMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddGenericParameter(deconMethod, GenericParameterAttributes.None, mb.GetOrAddString("U"), 1)
            let _ = mb.AddGenericParameterConstraint(gpT, mvar1Spec)
            let _ = mb.AddGenericParameter(pairDef, GenericParameterAttributes.None, mb.GetOrAddString("T1"), 0)
            let _ = mb.AddGenericParameter(pairDef, GenericParameterAttributes.None, mb.GetOrAddString("T2"), 1)
            let _ = mb.AddGenericParameter(rowsDef, GenericParameterAttributes.None, mb.GetOrAddString("X"), 0)
            return SerializePe(mb)
        }

        private func BuildHidingNonPublicNullConstImage(assemblyName string) []uint8 {
            let (mb, _, objRef) = InitBuilder(assemblyName)
            let strSig = BlobBuilder()
            BlobEncoder(strSig).FieldSignature().String()
            let strSigHandle = mb.GetOrAddBlob(strSig)

            // Field 1 (on Base): public const string Marker = "non-null"
            let baseField = mb.AddFieldDefinition(
                FieldAttributes.Public | FieldAttributes.Static | FieldAttributes.Literal | FieldAttributes.HasDefault,
                mb.GetOrAddString("Marker"),
                strSigHandle
            )
            let _ = mb.AddConstant(baseField, "non-null")

            // Field 2 (on DerivedInternal): internal const string Marker = null (Assembly = 3, shares bit 1 with Public = 6!)
            let internalField = mb.AddFieldDefinition(
                FieldAttributes.Assembly | FieldAttributes.Static | FieldAttributes.Literal | FieldAttributes.HasDefault,
                mb.GetOrAddString("Marker"),
                strSigHandle
            )
            let _ = mb.AddConstant(internalField, nil)

            // Field 3 (on DerivedProtected): protected const string Marker = null (Family = 4, shares bit 2 with Public = 6!)
            let protectedField = mb.AddFieldDefinition(
                FieldAttributes.Family | FieldAttributes.Static | FieldAttributes.Literal | FieldAttributes.HasDefault,
                mb.GetOrAddString("Marker"),
                strSigHandle
            )
            let _ = mb.AddConstant(protectedField, nil)

            // Field 4 (on PublicNullHolder): public const string NullMarker = null
            let publicNullField = mb.AddFieldDefinition(
                FieldAttributes.Public | FieldAttributes.Static | FieldAttributes.Literal | FieldAttributes.HasDefault,
                mb.GetOrAddString("NullMarker"),
                strSigHandle
            )
            let _ = mb.AddConstant(publicNullField, nil)

            // TypeDef 2: N5144.Base
            let baseDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("Base"),
                objRef,
                baseField,
                MetadataTokens.MethodDefinitionHandle(1)
            )
            // TypeDef 3: N5144.DerivedInternal : Base
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("DerivedInternal"),
                baseDef,
                internalField,
                MetadataTokens.MethodDefinitionHandle(1)
            )
            // TypeDef 4: N5144.DerivedProtected : Base
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("DerivedProtected"),
                baseDef,
                protectedField,
                MetadataTokens.MethodDefinitionHandle(1)
            )
            // TypeDef 5: N5144.PublicNullHolder
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("PublicNullHolder"),
                objRef,
                publicNullField,
                MetadataTokens.MethodDefinitionHandle(1)
            )
            return SerializePe(mb)
        }

        private func BuildEnumerableOfNullableObjectArrayConstraintImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let ienumRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            let nullableAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableAttribute")
            )
            let nullableArrCtorSig = BlobBuilder()
            BlobEncoder(nullableArrCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().SZArray().Byte()
                )
            let nullableArrCtor = mb.AddMemberReference(
                nullableAttrRef,
                mb.GetOrAddString(".ctor"),
                mb.GetOrAddBlob(nullableArrCtorSig)
            )
            // [Nullable([1, 1, 2])] on IEnumerable<object?[]> -> IEnumerable non-null (1), array non-null (1), element object? nullable (2)
            let flags112 = BlobBuilder()
            flags112.WriteUInt16(0x0001)
            flags112.WriteUInt32(3)
            flags112.WriteByte(1)
            flags112.WriteByte(1)
            flags112.WriteByte(2)
            flags112.WriteUInt16(0)
            let flags112Handle = mb.GetOrAddBlob(flags112)

            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("xs"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            // Deconstruct<T>(this IEnumerable<T> xs, out string first, out int count) where T : IEnumerable<object?[]>
            let deconSig = BlobBuilder()
            BlobEncoder(deconSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    p
                        .AddParameter()
                        .Type()
                        .GenericInstantiation(ienumRef, 1, isValueType: false)
                        .AddArgument()
                        .GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).String()
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let deconMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(deconSig),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(deconMethod, extAttrCtor, emptyBlobHandle)

            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("MutArrCovExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(extClass, ncCtor, ncBlobHandle)

            // TypeSpec: IEnumerable<object[]>
            let specBlob = BlobBuilder()
            BlobEncoder(specBlob)
                .TypeSpecificationSignature()
                .GenericInstantiation(ienumRef, 1, isValueType: false)
                .AddArgument()
                .SZArray()
                .Object()
            let ienumObjArrSpec = mb.AddTypeSpecification(mb.GetOrAddBlob(specBlob))

            let gp = mb.AddGenericParameter(deconMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let cHandle = mb.AddGenericParameterConstraint(gp, ienumObjArrSpec)
            let _ = mb.AddCustomAttribute(cHandle, nullableArrCtor, flags112Handle)
            return SerializePe(mb)
        }

        private func BuildEnumerableOfObject2DArrayConstraintImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let ienumRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("xs"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            // Deconstruct<T>(this IEnumerable<T> xs, out string first, out int count) where T : IEnumerable<object[,]>
            let deconSig = BlobBuilder()
            BlobEncoder(deconSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    p
                        .AddParameter()
                        .Type()
                        .GenericInstantiation(ienumRef, 1, isValueType: false)
                        .AddArgument()
                        .GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).String()
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let deconMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(deconSig),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(deconMethod, extAttrCtor, emptyBlobHandle)

            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("RectArrCovExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(extClass, ncCtor, ncBlobHandle)

            // TypeSpec: IEnumerable<object[,]>
            let specBlob = BlobBuilder()
            let argEnc = BlobEncoder(specBlob)
                .TypeSpecificationSignature()
                .GenericInstantiation(ienumRef, 1, isValueType: false)
                .AddArgument()
            argEnc.Array(
                (elem SignatureTypeEncoder) -> elem.Object(),
                (shape ArrayShapeEncoder) -> shape.Shape(2, ImmutableArray[int32].Empty, ImmutableArray[int32].Empty)
            )
            let ienumObj2DSpec = mb.AddTypeSpecification(mb.GetOrAddBlob(specBlob))

            let gp = mb.AddGenericParameter(deconMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddGenericParameterConstraint(gp, ienumObj2DSpec)
            return SerializePe(mb)
        }

        private func BuildIGroupingRepeatedExtensionDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let linqRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Linq"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let igroupingRef = mb.AddTypeReference(
                linqRef,
                mb.GetOrAddString("System.Linq"),
                mb.GetOrAddString("IGrouping`2")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("group"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("key"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("item"), 3)

            // Deconstruct<T>(this IGrouping<T, T> group, out T key, out T item)
            let deconSig = BlobBuilder()
            BlobEncoder(deconSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(igroupingRef, 2, isValueType: false)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                }
            )
            let deconMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(deconSig),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(deconMethod, extAttrCtor, emptyBlobHandle)

            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IGroupingDeconExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(extClass, ncCtor, ncBlobHandle)

            let gp = mb.AddGenericParameter(deconMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            AddNullable2Attribute(mb, runtimeRef, gp)
            return SerializePe(mb)
        }

        private func BuildMixedVarianceIGroupingExtensionDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let linqRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Linq"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let collectionsRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Collections"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let igroupingRef = mb.AddTypeReference(
                linqRef,
                mb.GetOrAddString("System.Linq"),
                mb.GetOrAddString("IGrouping`2")
            )
            let actionRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Action`1"))
            let listRef = mb.AddTypeReference(
                collectionsRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("List`1")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("group"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            // Deconstruct<T>(this IGrouping<Action<T>, List<T>> group, out T first, out int count)
            let deconSig = BlobBuilder()
            BlobEncoder(deconSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(igroupingRef, 2, isValueType: false)
                    g
                        .AddArgument()
                        .GenericInstantiation(actionRef, 1, isValueType: false)
                        .AddArgument()
                        .GenericMethodTypeParameter(0)
                    g
                        .AddArgument()
                        .GenericInstantiation(listRef, 1, isValueType: false)
                        .AddArgument()
                        .GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let deconMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(deconSig),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(deconMethod, extAttrCtor, emptyBlobHandle)

            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("MixedVarIGroupingExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(extClass, ncCtor, ncBlobHandle)

            let gp = mb.AddGenericParameter(deconMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            AddNullable2Attribute(mb, runtimeRef, gp)
            return SerializePe(mb)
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

        private func BuildIGroupingArrayExtensionDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let linqRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Linq"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let igroupingRef = mb.AddTypeReference(
                linqRef,
                mb.GetOrAddString("System.Linq"),
                mb.GetOrAddString("IGrouping`2")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("group"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("value"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            // Deconstruct<T>(this IGrouping<T[], T[]> group, out T value, out int count)
            let deconSig = BlobBuilder()
            BlobEncoder(deconSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(igroupingRef, 2, isValueType: false)
                    g.AddArgument().SZArray().GenericMethodTypeParameter(0)
                    g.AddArgument().SZArray().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let deconMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(deconSig),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(deconMethod, extAttrCtor, emptyBlobHandle)

            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("IGroupingArrayDeconExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(extClass, ncCtor, ncBlobHandle)

            let gp = mb.AddGenericParameter(deconMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            AddNullable2Attribute(mb, runtimeRef, gp)
            return SerializePe(mb)
        }

        private func BuildEnumerableTupleAndFuncExtensionDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let ienumRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )
            let vt2Ref = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("ValueTuple`2"))
            let func2Ref = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Func`2"))

            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            // 1. N5144Tuple.TupleDeconExt.Deconstruct<T, U>(this IEnumerable<ValueTuple<T, U>> items, out T first, out U second)
            let tp1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("items"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("second"), 3)
            let tupleSig = BlobBuilder()
            BlobEncoder(tupleSig).MethodSignature(genericParameterCount: 2, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let en = p.AddParameter().Type().GenericInstantiation(ienumRef, 1, isValueType: false)
                    let vt = en.AddArgument().GenericInstantiation(vt2Ref, 2, isValueType: true)
                    vt.AddArgument().GenericMethodTypeParameter(0)
                    vt.AddArgument().GenericMethodTypeParameter(1)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(1)
                }
            )
            let tupleMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(tupleSig),
                -1,
                tp1
            )
            let _ = mb.AddCustomAttribute(tupleMethod, extAttrCtor, emptyBlobHandle)

            let tupleClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144Tuple"),
                mb.GetOrAddString("TupleDeconExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                tupleMethod
            )
            let _ = mb.AddCustomAttribute(tupleClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(tupleClass, ncCtor, ncBlobHandle)

            // 2. N5144Func.FuncDeconExt.Deconstruct<T, R>(this IEnumerable<Func<T, R>> items, out T arg, out R ret)
            let fp1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("items"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("arg"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("ret"), 3)
            let funcSig = BlobBuilder()
            BlobEncoder(funcSig).MethodSignature(genericParameterCount: 2, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let en = p.AddParameter().Type().GenericInstantiation(ienumRef, 1, isValueType: false)
                    let fn = en.AddArgument().GenericInstantiation(func2Ref, 2, isValueType: false)
                    fn.AddArgument().GenericMethodTypeParameter(0)
                    fn.AddArgument().GenericMethodTypeParameter(1)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(1)
                }
            )
            let funcMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(funcSig),
                -1,
                fp1
            )
            let _ = mb.AddCustomAttribute(funcMethod, extAttrCtor, emptyBlobHandle)

            let funcClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144Func"),
                mb.GetOrAddString("FuncDeconExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                funcMethod
            )
            let _ = mb.AddCustomAttribute(funcClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(funcClass, ncCtor, ncBlobHandle)

            let tg0 = mb.AddGenericParameter(tupleMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let tg1 = mb.AddGenericParameter(tupleMethod, GenericParameterAttributes.None, mb.GetOrAddString("U"), 1)
            let fg0 = mb.AddGenericParameter(funcMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let fg1 = mb.AddGenericParameter(funcMethod, GenericParameterAttributes.None, mb.GetOrAddString("R"), 1)
            AddNullable2Attribute(mb, runtimeRef, tg0)
            AddNullable2Attribute(mb, runtimeRef, tg1)
            AddNullable2Attribute(mb, runtimeRef, fg0)
            AddNullable2Attribute(mb, runtimeRef, fg1)
            return SerializePe(mb)
        }

        private func BuildDerivedFromNullableGenericBaseImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let nc1Blob = BlobBuilder()
            nc1Blob.WriteUInt16(0x0001)
            nc1Blob.WriteByte(1)
            nc1Blob.WriteUInt16(0)
            let nc1Handle = mb.GetOrAddBlob(nc1Blob)

            let nullableAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableAttribute")
            )
            let nullableArrCtorSig = BlobBuilder()
            BlobEncoder(nullableArrCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().SZArray().Byte()
                )
            let nullableArrCtor = mb.AddMemberReference(
                nullableAttrRef,
                mb.GetOrAddString(".ctor"),
                mb.GetOrAddBlob(nullableArrCtorSig)
            )
            // [Nullable(new byte[] { 0, 2 })] on Derived: base type Base<string?>
            let flags02Blob = BlobBuilder()
            flags02Blob.WriteUInt16(0x0001)
            flags02Blob.WriteUInt32(2)
            flags02Blob.WriteByte(0)
            flags02Blob.WriteByte(2)
            flags02Blob.WriteUInt16(0)
            let flags02Handle = mb.GetOrAddBlob(flags02Blob)

            // Base<T> { public T Value; public T Prop { get; } }
            let valueFieldSig = BlobBuilder()
            BlobEncoder(valueFieldSig).FieldSignature().GenericTypeParameter(0)
            let valueField = mb.AddFieldDefinition(
                FieldAttributes.Public,
                mb.GetOrAddString("Value"),
                mb.GetOrAddBlob(valueFieldSig)
            )

            let getPropSig = BlobBuilder()
            BlobEncoder(getPropSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().GenericTypeParameter(0),
                (p ParametersEncoder) -> { }
            )
            let getPropMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("get_Prop"),
                mb.GetOrAddBlob(getPropSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let propSig = BlobBuilder()
            BlobEncoder(propSig).PropertySignature(isInstanceProperty: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().GenericTypeParameter(0),
                (p ParametersEncoder) -> { }
            )
            let propDef = mb.AddProperty(PropertyAttributes.None, mb.GetOrAddString("Prop"), mb.GetOrAddBlob(propSig))
            mb.AddMethodSemantics(propDef, MethodSemanticsAttributes.Getter, getPropMethod)

            let baseDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("Base`1"),
                objRef,
                valueField,
                getPropMethod
            )
            mb.AddPropertyMap(baseDef, propDef)
            let _ = mb.AddCustomAttribute(baseDef, ncCtor, nc1Handle)
            let baseGp = mb.AddGenericParameter(baseDef, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            AddNullable2Attribute(mb, runtimeRef, baseGp)

            // Derived : Base<string?>
            let baseSpecSig = BlobBuilder()
            let gi = BlobEncoder(baseSpecSig)
                .TypeSpecificationSignature()
                .GenericInstantiation(baseDef, 1, isValueType: false)
            gi.AddArgument().String()
            let baseSpec = mb.AddTypeSpecification(mb.GetOrAddBlob(baseSpecSig))

            let derivedDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("Derived"),
                baseSpec,
                MetadataTokens.FieldDefinitionHandle(2),
                MetadataTokens.MethodDefinitionHandle(2)
            )
            let _ = mb.AddCustomAttribute(derivedDef, ncCtor, nc1Handle)
            let _ = mb.AddCustomAttribute(derivedDef, nullableArrCtor, flags02Handle)
            return SerializePe(mb)
        }

        private func BuildNestedIEnumerableExtensionDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let ienumRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("xs"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            // Deconstruct<T>(this IEnumerable<IEnumerable<T>> xs, out T first, out int count)
            let deconSig = BlobBuilder()
            BlobEncoder(deconSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let outer = p.AddParameter().Type().GenericInstantiation(ienumRef, 1, isValueType: false)
                    let inner = outer.AddArgument().GenericInstantiation(ienumRef, 1, isValueType: false)
                    inner.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let deconMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(deconSig),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(deconMethod, extAttrCtor, emptyBlobHandle)

            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("NestedIEnumDeconExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(extClass, ncCtor, ncBlobHandle)

            let gp = mb.AddGenericParameter(deconMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            AddNullable2Attribute(mb, runtimeRef, gp)
            return SerializePe(mb)
        }

        private func BuildConcreteLeafVarianceExtensionDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let linqRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Linq"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let collectionsRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Collections"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let igroupingRef = mb.AddTypeReference(
                linqRef,
                mb.GetOrAddString("System.Linq"),
                mb.GetOrAddString("IGrouping`2")
            )
            let dictRef = mb.AddTypeReference(
                collectionsRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("Dictionary`2")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            // 1. N5144Cov.CovConcreteExt.Deconstruct<T>(this IGrouping<T, object> g, out T key, out int count)
            let cp1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("g"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("key"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)
            let covSig = BlobBuilder()
            BlobEncoder(covSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(igroupingRef, 2, isValueType: false)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    g.AddArgument().Object()
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let covMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(covSig),
                -1,
                cp1
            )
            let _ = mb.AddCustomAttribute(covMethod, extAttrCtor, emptyBlobHandle)
            let covClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144Cov"),
                mb.GetOrAddString("CovConcreteExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                covMethod
            )
            let _ = mb.AddCustomAttribute(covClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(covClass, ncCtor, ncBlobHandle)

            // 2. N5144Inv.InvConcreteExt.Deconstruct<T>(this Dictionary<T, object> d, out T key, out int count)
            let ip1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("d"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("key"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)
            let invSig = BlobBuilder()
            BlobEncoder(invSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let d = p.AddParameter().Type().GenericInstantiation(dictRef, 2, isValueType: false)
                    d.AddArgument().GenericMethodTypeParameter(0)
                    d.AddArgument().Object()
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let invMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(invSig),
                -1,
                ip1
            )
            let _ = mb.AddCustomAttribute(invMethod, extAttrCtor, emptyBlobHandle)
            let invClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144Inv"),
                mb.GetOrAddString("InvConcreteExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                invMethod
            )
            let _ = mb.AddCustomAttribute(invClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(invClass, ncCtor, ncBlobHandle)

            let cgp = mb.AddGenericParameter(covMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let igp = mb.AddGenericParameter(invMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            AddNullable2Attribute(mb, runtimeRef, cgp)
            AddNullable2Attribute(mb, runtimeRef, igp)
            return SerializePe(mb)
        }

        private func BuildUpperBoundCandidateExtensionDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let linqRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Linq"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let igroupingRef = mb.AddTypeReference(
                linqRef,
                mb.GetOrAddString("System.Linq"),
                mb.GetOrAddString("IGrouping`2")
            )
            let actionRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Action`1"))
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("source"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("value"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            // Deconstruct<T>(this IGrouping<Action<T>, IGrouping<T, T>> source, out T value, out int count)
            let deconSig = BlobBuilder()
            BlobEncoder(deconSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let outer = p.AddParameter().Type().GenericInstantiation(igroupingRef, 2, isValueType: false)
                    let act = outer.AddArgument().GenericInstantiation(actionRef, 1, isValueType: false)
                    act.AddArgument().GenericMethodTypeParameter(0)
                    let inner = outer.AddArgument().GenericInstantiation(igroupingRef, 2, isValueType: false)
                    inner.AddArgument().GenericMethodTypeParameter(0)
                    inner.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let deconMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(deconSig),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(deconMethod, extAttrCtor, emptyBlobHandle)
            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("UpperCandExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(extClass, ncCtor, ncBlobHandle)

            let gp = mb.AddGenericParameter(deconMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            AddNullable2Attribute(mb, runtimeRef, gp)
            return SerializePe(mb)
        }

        private func BuildThreeLevelPrivateShadowingImage(assemblyName string) []uint8 {
            let (mb, _, objRef) = InitBuilder(assemblyName)

            // 1. N5144.Item
            let itemDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("Item"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )

            // 2. N5144.A { public Item Value; public Item Prop { get; } }
            let aFieldSig = BlobBuilder()
            BlobEncoder(aFieldSig).FieldSignature().Type(itemDef, isValueType: false)
            let aField = mb.AddFieldDefinition(
                FieldAttributes.Public,
                mb.GetOrAddString("Value"),
                mb.GetOrAddBlob(aFieldSig)
            )
            let aGetSig = BlobBuilder()
            BlobEncoder(aGetSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Type(itemDef, isValueType: false),
                (p ParametersEncoder) -> { }
            )
            let aGetMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("get_Prop"),
                mb.GetOrAddBlob(aGetSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let aPropSig = BlobBuilder()
            BlobEncoder(aPropSig).PropertySignature(isInstanceProperty: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Type(itemDef, isValueType: false),
                (p ParametersEncoder) -> { }
            )
            let aProp = mb.AddProperty(PropertyAttributes.None, mb.GetOrAddString("Prop"), mb.GetOrAddBlob(aPropSig))
            mb.AddMethodSemantics(aProp, MethodSemanticsAttributes.Getter, aGetMethod)

            let aDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("A"),
                objRef,
                aField,
                aGetMethod
            )
            mb.AddPropertyMap(aDef, aProp)

            // 3. N5144.B : A { private int Value; private int Prop { get; } }
            let bFieldSig = BlobBuilder()
            BlobEncoder(bFieldSig).FieldSignature().Int32()
            let bField = mb.AddFieldDefinition(
                FieldAttributes.Private,
                mb.GetOrAddString("Value"),
                mb.GetOrAddBlob(bFieldSig)
            )
            let bGetSig = BlobBuilder()
            BlobEncoder(bGetSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Int32(),
                (p ParametersEncoder) -> { }
            )
            let bGetMethod = mb.AddMethodDefinition(
                MethodAttributes.Private | MethodAttributes.HideBySig | MethodAttributes.SpecialName,
                MethodImplAttributes.IL,
                mb.GetOrAddString("get_Prop"),
                mb.GetOrAddBlob(bGetSig),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let bPropSig = BlobBuilder()
            BlobEncoder(bPropSig).PropertySignature(isInstanceProperty: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Type().Int32(),
                (p ParametersEncoder) -> { }
            )
            let bProp = mb.AddProperty(PropertyAttributes.None, mb.GetOrAddString("Prop"), mb.GetOrAddBlob(bPropSig))
            mb.AddMethodSemantics(bProp, MethodSemanticsAttributes.Getter, bGetMethod)

            let bDef = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("B"),
                aDef,
                bField,
                bGetMethod
            )
            mb.AddPropertyMap(bDef, bProp)

            // 4. N5144.C : B {}
            let _ = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("C"),
                bDef,
                MetadataTokens.FieldDefinitionHandle(3),
                MetadataTokens.MethodDefinitionHandle(3)
            )
            return SerializePe(mb)
        }

        private func BuildClosedGenericAndArrayPatternDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let linqRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Linq"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let igroupingRef = mb.AddTypeReference(
                linqRef,
                mb.GetOrAddString("System.Linq"),
                mb.GetOrAddString("IGrouping`2")
            )
            let actionRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Action`1"))
            let ienumRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            // 1. N5144Gen.GenLeafExt.Deconstruct<T>(this IGrouping<T, Action<IEnumerable<string>>> g, out T key, out int count)
            let gp1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("g"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("key"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)
            let genSig = BlobBuilder()
            BlobEncoder(genSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(igroupingRef, 2, isValueType: false)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    let act = g.AddArgument().GenericInstantiation(actionRef, 1, isValueType: false)
                    let en = act.AddArgument().GenericInstantiation(ienumRef, 1, isValueType: false)
                    en.AddArgument().String()
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let genMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(genSig),
                -1,
                gp1
            )
            let _ = mb.AddCustomAttribute(genMethod, extAttrCtor, emptyBlobHandle)
            let genClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144Gen"),
                mb.GetOrAddString("GenLeafExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                genMethod
            )
            let _ = mb.AddCustomAttribute(genClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(genClass, ncCtor, ncBlobHandle)

            // 2. N5144Arr.ArrLeafExt.Deconstruct<T>(this IGrouping<T, Action<string[]>> g, out T key, out int count)
            let ap1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("g"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("key"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)
            let arrSig = BlobBuilder()
            BlobEncoder(arrSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(igroupingRef, 2, isValueType: false)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    let act = g.AddArgument().GenericInstantiation(actionRef, 1, isValueType: false)
                    act.AddArgument().SZArray().String()
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let arrMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(arrSig),
                -1,
                ap1
            )
            let _ = mb.AddCustomAttribute(arrMethod, extAttrCtor, emptyBlobHandle)
            let arrClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144Arr"),
                mb.GetOrAddString("ArrLeafExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                arrMethod
            )
            let _ = mb.AddCustomAttribute(arrClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(arrClass, ncCtor, ncBlobHandle)

            let ggp = mb.AddGenericParameter(genMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let agp = mb.AddGenericParameter(arrMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            AddNullable2Attribute(mb, runtimeRef, ggp)
            AddNullable2Attribute(mb, runtimeRef, agp)
            return SerializePe(mb)
        }

        private func BuildConstrainedMixedBoundsDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let linqRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Linq"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let igroupingRef = mb.AddTypeReference(
                linqRef,
                mb.GetOrAddString("System.Linq"),
                mb.GetOrAddString("IGrouping`2")
            )
            let actionRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Action`1"))
            let idispRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("IDisposable")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("value"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            // Deconstruct<T>(this IGrouping<Action<T>, T> value, out T first, out int count) where T : IDisposable
            let deconSig = BlobBuilder()
            BlobEncoder(deconSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(igroupingRef, 2, isValueType: false)
                    let act = g.AddArgument().GenericInstantiation(actionRef, 1, isValueType: false)
                    act.AddArgument().GenericMethodTypeParameter(0)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let deconMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(deconSig),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(deconMethod, extAttrCtor, emptyBlobHandle)
            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("ConstrainedMixedExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(extClass, ncCtor, ncBlobHandle)

            let gp = mb.AddGenericParameter(deconMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddGenericParameterConstraint(gp, idispRef)
            return SerializePe(mb)
        }

        private func BuildOpenContravariantDeferredPatternImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let linqRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Linq"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let igroupingRef = mb.AddTypeReference(
                linqRef,
                mb.GetOrAddString("System.Linq"),
                mb.GetOrAddString("IGrouping`2")
            )
            let actionRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Action`1"))
            let ienumRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            // 1. N5144OpenGen.OpenGenExt.Deconstruct<T>(this IGrouping<T, Action<IEnumerable<T>>> g, out T key, out int count)
            let gp1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("g"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("key"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)
            let genSig = BlobBuilder()
            BlobEncoder(genSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(igroupingRef, 2, isValueType: false)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    let act = g.AddArgument().GenericInstantiation(actionRef, 1, isValueType: false)
                    let en = act.AddArgument().GenericInstantiation(ienumRef, 1, isValueType: false)
                    en.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let genMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(genSig),
                -1,
                gp1
            )
            let _ = mb.AddCustomAttribute(genMethod, extAttrCtor, emptyBlobHandle)
            let genClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144OpenGen"),
                mb.GetOrAddString("OpenGenExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                genMethod
            )
            let _ = mb.AddCustomAttribute(genClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(genClass, ncCtor, ncBlobHandle)

            // 2. N5144OpenArr.OpenArrExt.Deconstruct<T>(this IGrouping<T, Action<T[]>> g, out T key, out int count)
            let ap1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("g"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("key"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)
            let arrSig = BlobBuilder()
            BlobEncoder(arrSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(igroupingRef, 2, isValueType: false)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    let act = g.AddArgument().GenericInstantiation(actionRef, 1, isValueType: false)
                    act.AddArgument().SZArray().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let arrMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(arrSig),
                -1,
                ap1
            )
            let _ = mb.AddCustomAttribute(arrMethod, extAttrCtor, emptyBlobHandle)
            let arrClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144OpenArr"),
                mb.GetOrAddString("OpenArrExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                arrMethod
            )
            let _ = mb.AddCustomAttribute(arrClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(arrClass, ncCtor, ncBlobHandle)

            let ggp = mb.AddGenericParameter(genMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let agp = mb.AddGenericParameter(arrMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            AddNullable2Attribute(mb, runtimeRef, ggp)
            AddNullable2Attribute(mb, runtimeRef, agp)
            return SerializePe(mb)
        }

        private func BuildNotNullConstrainedMixedBoundsDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let linqRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Linq"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let igroupingRef = mb.AddTypeReference(
                linqRef,
                mb.GetOrAddString("System.Linq"),
                mb.GetOrAddString("IGrouping`2")
            )
            let actionRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Action`1"))
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            // 1. N5144NotNull: Deconstruct<T>(this IGrouping<Action<T>, T> value, out T first, out int count) where T : notnull
            //    (Under [NullableContext(1)], an unannotated GenericParameter without [Nullable(2)] encodes `where T : notnull`.)
            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("value"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)
            let sig1 = BlobBuilder()
            BlobEncoder(sig1).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(igroupingRef, 2, isValueType: false)
                    let act = g.AddArgument().GenericInstantiation(actionRef, 1, isValueType: false)
                    act.AddArgument().GenericMethodTypeParameter(0)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let m1 = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(sig1),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(m1, extAttrCtor, emptyBlobHandle)
            let c1 = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144NotNull"),
                mb.GetOrAddString("NotNullRankExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                m1
            )
            let _ = mb.AddCustomAttribute(c1, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(c1, ncCtor, ncBlobHandle)

            // 2. N5144ClassNN: Deconstruct<T>(this IGrouping<Action<T>, T> value, out T first, out int count) where T : class (non-null)
            let p2 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("value"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)
            let m2 = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(sig1),
                -1,
                p2
            )
            let _ = mb.AddCustomAttribute(m2, extAttrCtor, emptyBlobHandle)
            let c2 = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144ClassNN"),
                mb.GetOrAddString("ClassNonNullRankExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                m2
            )
            let _ = mb.AddCustomAttribute(c2, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(c2, ncCtor, ncBlobHandle)

            let _ = mb.AddGenericParameter(m1, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddGenericParameter(
                m2,
                GenericParameterAttributes.ReferenceTypeConstraint,
                mb.GetOrAddString("T"),
                0
            )
            return SerializePe(mb)
        }

        private func BuildAnnotatedConstraintMixedBoundsDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let linqRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Linq"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let igroupingRef = mb.AddTypeReference(
                linqRef,
                mb.GetOrAddString("System.Linq"),
                mb.GetOrAddString("IGrouping`2")
            )
            let actionRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Action`1"))
            let ienumRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("value"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            // Deconstruct<T>(this IGrouping<Action<T>, T> value, out T first, out int count) where T : IEnumerable<string>
            let deconSig = BlobBuilder()
            BlobEncoder(deconSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(igroupingRef, 2, isValueType: false)
                    let act = g.AddArgument().GenericInstantiation(actionRef, 1, isValueType: false)
                    act.AddArgument().GenericMethodTypeParameter(0)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let deconMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(deconSig),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(deconMethod, extAttrCtor, emptyBlobHandle)
            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("AnnotConstrMixedExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(extClass, ncCtor, ncBlobHandle)

            let ienumStrSpecSig = BlobBuilder()
            BlobEncoder(ienumStrSpecSig)
                .TypeSpecificationSignature()
                .GenericInstantiation(ienumRef, 1, isValueType: false)
                .AddArgument()
                .String()
            let ienumStrSpec = mb.AddTypeSpecification(mb.GetOrAddBlob(ienumStrSpecSig))
            let gp = mb.AddGenericParameter(deconMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            let _ = mb.AddGenericParameterConstraint(gp, ienumStrSpec)
            return SerializePe(mb)
        }

        private func BuildEnumerableListExtensionDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let collectionsRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Collections"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let ienumRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )
            let listRef = mb.AddTypeReference(
                collectionsRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("List`1")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("items"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            // Deconstruct<T>(this IEnumerable<List<T>> items, out T first, out int count)
            let deconSig = BlobBuilder()
            BlobEncoder(deconSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let outer = p.AddParameter().Type().GenericInstantiation(ienumRef, 1, isValueType: false)
                    let inner = outer.AddArgument().GenericInstantiation(listRef, 1, isValueType: false)
                    inner.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let deconMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(deconSig),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(deconMethod, extAttrCtor, emptyBlobHandle)
            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("EnumListDeconExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(extClass, ncCtor, ncBlobHandle)

            let gp = mb.AddGenericParameter(deconMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            AddNullable2Attribute(mb, runtimeRef, gp)
            return SerializePe(mb)
        }

        private func BuildEnumerableTExtensionDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let ienumRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Collections.Generic"),
                mb.GetOrAddString("IEnumerable`1")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("items"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            // Deconstruct<T>(this IEnumerable<T> items, out T first, out int count)
            let deconSig = BlobBuilder()
            BlobEncoder(deconSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let en = p.AddParameter().Type().GenericInstantiation(ienumRef, 1, isValueType: false)
                    en.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let deconMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(deconSig),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(deconMethod, extAttrCtor, emptyBlobHandle)
            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("EnumTDeconExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(extClass, ncCtor, ncBlobHandle)

            let gp = mb.AddGenericParameter(deconMethod, GenericParameterAttributes.None, mb.GetOrAddString("T"), 0)
            AddNullable2Attribute(mb, runtimeRef, gp)
            return SerializePe(mb)
        }

        private func BuildClassIDisposableConstrainedMixedBoundsDeconstructImage(assemblyName string) []uint8 {
            let (mb, runtimeRef, objRef) = InitBuilder(assemblyName)
            let linqRef = mb.AddAssemblyReference(
                mb.GetOrAddString("System.Linq"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                default(AssemblyFlags),
                default(BlobHandle)
            )
            let igroupingRef = mb.AddTypeReference(
                linqRef,
                mb.GetOrAddString("System.Linq"),
                mb.GetOrAddString("IGrouping`2")
            )
            let actionRef = mb.AddTypeReference(runtimeRef, mb.GetOrAddString("System"), mb.GetOrAddString("Action`1"))
            let idispRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System"),
                mb.GetOrAddString("IDisposable")
            )
            let extAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("ExtensionAttribute")
            )
            let extAttrSig = BlobBuilder()
            BlobEncoder(extAttrSig).MethodSignature(isInstanceMethod: true).Parameters(
                0,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> { }
            )
            let extAttrCtor = mb.AddMemberReference(extAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(extAttrSig))
            let emptyBlob = BlobBuilder()
            emptyBlob.WriteUInt16(0x0001)
            emptyBlob.WriteUInt16(0)
            let emptyBlobHandle = mb.GetOrAddBlob(emptyBlob)
            let _ = mb.AddCustomAttribute(EntityHandle.AssemblyDefinition, extAttrCtor, emptyBlobHandle)

            let ncAttrRef = mb.AddTypeReference(
                runtimeRef,
                mb.GetOrAddString("System.Runtime.CompilerServices"),
                mb.GetOrAddString("NullableContextAttribute")
            )
            let ncCtorSig = BlobBuilder()
            BlobEncoder(ncCtorSig)
                .MethodSignature(isInstanceMethod: true)
                .Parameters(
                    1,
                    (r ReturnTypeEncoder) -> r.Void(),
                    (p ParametersEncoder) -> p.AddParameter().Type().Byte()
                )
            let ncCtor = mb.AddMemberReference(ncAttrRef, mb.GetOrAddString(".ctor"), mb.GetOrAddBlob(ncCtorSig))
            let ncBlob = BlobBuilder()
            ncBlob.WriteUInt16(0x0001)
            ncBlob.WriteByte(1)
            ncBlob.WriteUInt16(0)
            let ncBlobHandle = mb.GetOrAddBlob(ncBlob)

            let p1 = mb.AddParameter(ParameterAttributes.None, mb.GetOrAddString("value"), 1)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("first"), 2)
            let _ = mb.AddParameter(ParameterAttributes.Out, mb.GetOrAddString("count"), 3)

            // Deconstruct<T>(this IGrouping<Action<T>, T> value, out T first, out int count) where T : class, IDisposable
            let deconSig = BlobBuilder()
            BlobEncoder(deconSig).MethodSignature(genericParameterCount: 1, isInstanceMethod: false).Parameters(
                3,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> {
                    let g = p.AddParameter().Type().GenericInstantiation(igroupingRef, 2, isValueType: false)
                    let act = g.AddArgument().GenericInstantiation(actionRef, 1, isValueType: false)
                    act.AddArgument().GenericMethodTypeParameter(0)
                    g.AddArgument().GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).GenericMethodTypeParameter(0)
                    p.AddParameter().Type(isByRef: true).Int32()
                }
            )
            let deconMethod = mb.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static | MethodAttributes.HideBySig,
                MethodImplAttributes.IL,
                mb.GetOrAddString("Deconstruct"),
                mb.GetOrAddBlob(deconSig),
                -1,
                p1
            )
            let _ = mb.AddCustomAttribute(deconMethod, extAttrCtor, emptyBlobHandle)
            let extClass = mb.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed,
                mb.GetOrAddString("N5144"),
                mb.GetOrAddString("ClassDispMixedExt"),
                objRef,
                MetadataTokens.FieldDefinitionHandle(1),
                deconMethod
            )
            let _ = mb.AddCustomAttribute(extClass, extAttrCtor, emptyBlobHandle)
            let _ = mb.AddCustomAttribute(extClass, ncCtor, ncBlobHandle)

            let gp = mb.AddGenericParameter(
                deconMethod,
                GenericParameterAttributes.ReferenceTypeConstraint,
                mb.GetOrAddString("T"),
                0
            )
            let _ = mb.AddGenericParameterConstraint(gp, idispRef)
            return SerializePe(mb)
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
