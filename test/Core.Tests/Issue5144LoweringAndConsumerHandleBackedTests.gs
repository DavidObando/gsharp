// <copyright file="Issue5144LoweringAndConsumerHandleBackedTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Lowering.Iterators
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Runtime.InteropServices
import System.Text
import System.Text.RegularExpressions
import Xunit

/// ADR-0209 PR 6c (#5144): regression guard and handle-backed behavioral tests covering
/// Lowering, CodeFixes, InternalAnalyzers metadata overrides, StructValue, and
/// SemanticModel.{Receivers,ExpectedType}.
open class Issue5144LoweringAndConsumerHandleBackedTests {
    @Fact
    func No_ClrType_References_In_Migrated_6c_Subsystems() {
        let offenders = List[string]()
        var scannedFiles = 0

        let roots = []string{
            "src/Core/CodeAnalysis/Lowering",
            "src/Core/CodeAnalysis/CodeFixes",
            "src/Analyzers/InternalAnalyzers"
        }
        for file in TestSource.SourceFiles(SearchOption.AllDirectories, roots) {
            scannedFiles++
            ScanFile(file, offenders)
        }

        let singleFiles = []string{
            "src/Core/CodeAnalysis/StructValue",
            "src/Core/CodeAnalysis/SemanticModel.Receivers",
            "src/Core/CodeAnalysis/SemanticModel.ExpectedType"
        }
        for rel in singleFiles {
            let fullPath = TestSource.SourcePath(rel)
            Assert.True(File.Exists(fullPath), "Expected source file not found: $fullPath")
            scannedFiles++
            ScanFile(fullPath, offenders)
        }

        Assert.True(scannedFiles >= 20, "Expected at least 20 scanned files, got $scannedFiles.")
        if offenders.Count > 0 {
            let sb = StringBuilder()
            sb.AppendLine(
                "ADR-0209 PR 6c regression: found ${offenders.Count} `.ClrType` reference(s) in migrated subsystems:"
            )
            for offender in offenders {
                sb.AppendLine("  $offender")
            }
            Assert.Fail(sb.ToString())
        }
    }

    @Fact
    func AsyncIteratorDetection_Handles_HandleBacked_Constructed_Symbols() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let asyncEnumDef = RequireType(coreLib, "System.Collections.Generic.IAsyncEnumerable`1")
        let asyncEnumeratorDef = RequireType(coreLib, "System.Collections.Generic.IAsyncEnumerator`1")
        let taskDef = RequireType(coreLib, "System.Threading.Tasks.Task`1")

        let asyncEnumInt = set.GetConstructed(asyncEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let asyncEnumeratorStr = set.GetConstructed(
            asyncEnumeratorDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
        )
        let taskInt = set.GetConstructed(taskDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))

        Assert.Null(asyncEnumInt.ClrType)
        Assert.Null(asyncEnumeratorStr.ClrType)
        Assert.Null(taskInt.ClrType)

        Assert.True(AsyncIteratorDetection.IsAsyncEnumerable(asyncEnumInt))
        Assert.False(AsyncIteratorDetection.IsAsyncEnumerable(asyncEnumeratorStr))
        Assert.False(AsyncIteratorDetection.IsAsyncEnumerable(taskInt))

        Assert.Same(TypeSymbol.Int32, AsyncIteratorDetection.GetElementType(asyncEnumInt))
        Assert.Same(TypeSymbol.String, AsyncIteratorDetection.GetElementType(asyncEnumeratorStr))
        Assert.Null(AsyncIteratorDetection.GetElementType(taskInt))
    }

    @Fact
    func IteratorRewriter_Handles_HandleBacked_Generic_And_NonGeneric_Enumerables() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let enumGenericDef = RequireType(coreLib, "System.Collections.Generic.IEnumerable`1")
        let enumeratorGenericDef = RequireType(coreLib, "System.Collections.Generic.IEnumerator`1")
        let enumNonGeneric = RequireType(coreLib, "System.Collections.IEnumerable")
        let enumeratorNonGeneric = RequireType(coreLib, "System.Collections.IEnumerator")
        let taskDef = RequireType(coreLib, "System.Threading.Tasks.Task`1")

        let enumInt = set.GetConstructed(enumGenericDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let enumeratorStr = set.GetConstructed(
            enumeratorGenericDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
        )
        let taskInt = set.GetConstructed(taskDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))

        Assert.Null(enumInt.ClrType)
        Assert.Null(enumNonGeneric.ClrType)

        Assert.True(IteratorRewriter.ReturnsEnumerable(enumInt))
        Assert.True(IteratorRewriter.ReturnsEnumerable(enumNonGeneric))
        Assert.False(IteratorRewriter.ReturnsEnumerable(enumeratorStr))
        Assert.False(IteratorRewriter.ReturnsEnumerable(enumeratorNonGeneric))
        Assert.False(IteratorRewriter.ReturnsEnumerable(taskInt))
    }

    @Fact
    func RuntimeAsyncEligibility_And_AwaitableShape_Handle_HandleBacked_Symbols() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let taskType = RequireType(coreLib, "System.Threading.Tasks.Task")
        let taskGenericDef = RequireType(coreLib, "System.Threading.Tasks.Task`1")
        let valueTaskGenericDef = RequireType(coreLib, "System.Threading.Tasks.ValueTask`1")
        let stringType = RequireType(coreLib, "System.String")
        let asyncBuilderAttr = RequireType(coreLib, "System.Runtime.CompilerServices.AsyncMethodBuilderAttribute")

        let taskInt = set.GetConstructed(taskGenericDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let valueTaskStr = set.GetConstructed(valueTaskGenericDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))

        Assert.Null(taskType.ClrType)
        Assert.Null(taskInt.ClrType)
        Assert.Null(valueTaskStr.ClrType)
        Assert.Null(asyncBuilderAttr.ClrType)

        Assert.True(AwaitableShape.IsAwaitable(taskType))
        Assert.True(AwaitableShape.IsAwaitable(taskInt))
        Assert.True(AwaitableShape.IsAwaitable(valueTaskStr))
        Assert.False(AwaitableShape.IsAwaitable(stringType))

        let resolvedTask = AwaitableShape.Resolve(taskType, resolver)
        Assert.NotNull(resolvedTask)
        Assert.Equal("System.Runtime.CompilerServices.TaskAwaiter", resolvedTask!!.AwaiterType.FullName)
        let resolvedTaskInt = AwaitableShape.Resolve(taskInt, resolver)
        Assert.NotNull(resolvedTaskInt)
        Assert.Equal("System.Int32", resolvedTaskInt!!.ResultType.FullName)
        let resolvedValueTaskStr = AwaitableShape.Resolve(valueTaskStr, resolver)
        Assert.NotNull(resolvedValueTaskStr)
        Assert.Equal("System.String", resolvedValueTaskStr!!.ResultType.FullName)

        // Finding 2: handle-backed Task[SourceType] / ValueTask[SourceType] must use CompilationImportContext without throwing.
        let context = CompilationImportContext(set)
        let sourceStruct = StructSymbol(
            "LocalAwaitPayload",
            ImmutableArray[FieldSymbol].Empty,
            Accessibility.Public,
            nil,
            "Test",
            false,
            false,
            false,
            ImmutableArray[ParameterSymbol].Empty,
            false,
            nil,
            nil
        )
        let sourceTp = TypeParameterSymbol("TLocal", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let valueTaskOfSource = context.GetConstructed(
            valueTaskGenericDef,
            ImmutableArray.Create[TypeSymbol](sourceStruct)
        )
        let taskOfSourceTp = context.GetConstructed(taskGenericDef, ImmutableArray.Create[TypeSymbol](sourceTp))
        Assert.True(AwaitableShape.IsAwaitable(valueTaskOfSource))
        Assert.True(AwaitableShape.IsAwaitable(taskOfSourceTp))
        Assert.NotNull(AwaitableShape.Resolve(valueTaskOfSource, resolver))
        Assert.NotNull(AwaitableShape.Resolve(taskOfSourceTp, resolver))

        // Finding 3: RuntimeAsyncEligibility rejects handle-backed awaitables lacking legacy ClrType until emit migrates,
        // while accepting legacy reflected awaitables and rejecting non-awaitables.
        let handleAwaitOperand = BoundDefaultExpression(nil, taskType)
        let handleAwaitExpr = BoundAwaitExpression(nil, handleAwaitOperand, TypeSymbol.Void)
        let bodyWithHandleTask = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](BoundExpressionStatement(nil, handleAwaitExpr))
        )
        Assert.False(RuntimeAsyncEligibility.IsPreparedBodyEligible(bodyWithHandleTask))

        let legacyTaskSymbol = ImportedTypeSymbol.GetWithoutNullability(
            typeof(System.Threading.Tasks.Task),
            NullabilityFreeReason.TypeLiteral
        )
        let legacyAwaitExpr = BoundAwaitExpression(nil, BoundDefaultExpression(nil, legacyTaskSymbol), TypeSymbol.Void)
        let bodyWithLegacyTask = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](BoundExpressionStatement(nil, legacyAwaitExpr))
        )
        Assert.True(RuntimeAsyncEligibility.IsPreparedBodyEligible(bodyWithLegacyTask))

        let badAwaitOperand = BoundDefaultExpression(nil, stringType)
        let badAwaitExpr = BoundAwaitExpression(nil, badAwaitOperand, TypeSymbol.Void)
        let bodyWithNonAwaitable = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](BoundExpressionStatement(nil, badAwaitExpr))
        )
        Assert.False(RuntimeAsyncEligibility.IsPreparedBodyEligible(bodyWithNonAwaitable))

        let tree = SyntaxTree.Parse("package P\n@MyAttr\nfunc f() {}\n")
        let annotation = tree.Root.DescendantNodesAndSelf().OfType[AnnotationSyntax]().First()
        let customAttr = BoundAttribute(
            annotation,
            asyncBuilderAttr,
            AttributeTargetKind.Method,
            ImmutableArray[BoundAttributeArgument].Empty,
            ImmutableArray[BoundAttributeArgument].Empty
        )
        let fnWithoutAttr = FunctionSymbol("run", ImmutableArray[ParameterSymbol].Empty, TypeSymbol.Int32){
            IsAsync = true
        }
        let fnWithAttr = FunctionSymbol("runCustom", ImmutableArray[ParameterSymbol].Empty, TypeSymbol.Int32){
            IsAsync = true
        }
        fnWithAttr.SetAttributes(ImmutableArray.Create(customAttr))

        let capabilities = CreateDummyRuntimeAsyncCapabilities()
        let emptyBody = BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty)
        Assert.True(RuntimeAsyncEligibility.IsEligibleLambda(fnWithoutAttr, fnWithoutAttr, emptyBody, capabilities))
        Assert.False(RuntimeAsyncEligibility.IsEligibleLambda(fnWithAttr, fnWithAttr, emptyBody, capabilities))
    }

    @Fact
    func LoweringQueries_Handle_HandleBacked_Primitives_Arrays_Interfaces_ByRefLike_And_Generics() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let voidType = RequireType(coreLib, "System.Void")
        let objectType = RequireType(coreLib, "System.Object")
        let boolType = RequireType(coreLib, "System.Boolean")
        let dateTimeType = RequireType(coreLib, "System.DateTime")
        let disposableType = RequireType(coreLib, "System.IDisposable")
        let taskDef = RequireType(coreLib, "System.Threading.Tasks.Task`1")
        let spanDef = RequireType(coreLib, "System.Span`1")
        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let kvpDef = RequireType(coreLib, "System.Collections.Generic.KeyValuePair`2")

        let taskInt = set.GetConstructed(taskDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let taskStr = set.GetConstructed(taskDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let spanInt = set.GetConstructed(spanDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let listInt = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let kvpStrInt = set.GetConstructed(
            kvpDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Int32)
        )
        let nonVectorArr = set.GetNonVectorArray(TypeSymbol.Int32)
        let vectorArr = set.GetArray(TypeSymbol.Int32)

        Assert.True(MetadataTypeSymbolQueries.IsVoidType(voidType))
        Assert.False(MetadataTypeSymbolQueries.IsVoidType(objectType))
        Assert.True(MetadataTypeSymbolQueries.IsObjectType(objectType))
        Assert.False(MetadataTypeSymbolQueries.IsObjectType(boolType))
        Assert.True(MetadataTypeSymbolQueries.IsBoolType(boolType))
        Assert.False(MetadataTypeSymbolQueries.IsBoolType(voidType))

        Assert.True(MetadataTypeSymbolQueries.IsValueType(dateTimeType))
        Assert.True(MetadataTypeSymbolQueries.IsValueType(NullableTypeSymbol.Get(dateTimeType)))
        Assert.False(MetadataTypeSymbolQueries.IsValueType(objectType))

        Assert.True(MetadataTypeSymbolQueries.IsImportedInterface(disposableType))
        Assert.False(MetadataTypeSymbolQueries.IsImportedInterface(objectType))

        Assert.True(MetadataTypeSymbolQueries.IsNonVectorArrayType(nonVectorArr))
        Assert.False(MetadataTypeSymbolQueries.IsNonVectorArrayType(vectorArr))

        Assert.True(TypeSymbol.IsByRefLike(spanInt))
        Assert.False(TypeSymbol.IsByRefLike(listInt))

        Assert.True(MetadataTypeSymbolQueries.HaveSameGenericDefinition(taskInt, taskStr))
        Assert.False(MetadataTypeSymbolQueries.HaveSameGenericDefinition(taskInt, listInt))

        Assert.True(MetadataTypeSymbolQueries.TryReconstructSingleArgGeneric(taskInt, TypeSymbol.Bool, out var rebuilt))
        let rebuiltConstructed = Assert.IsType[ConstructedMetadataTypeSymbol](rebuilt)
        Assert.Same(taskDef, rebuiltConstructed.Definition)
        Assert.Same(TypeSymbol.Bool, rebuiltConstructed.TypeArguments[0])

        MetadataTypeSymbolQueries.ResolveKeyValuePairProperties(
            kvpStrInt,
            out var keyProp,
            out var valueProp,
            out var keyType,
            out var valueType,
            resolver
        )
        Assert.Equal("Key", keyProp.Name)
        Assert.Equal("Value", valueProp.Name)
        Assert.Equal("System.String", keyProp.PropertyType.FullName)
        Assert.Equal("System.Int32", valueProp.PropertyType.FullName)
        Assert.Same(TypeSymbol.String, keyType)
        Assert.Same(TypeSymbol.Int32, valueType)

        // Finding 8: different handle-backed generic definitions with identical arguments are NOT runtime-equivalent.
        Assert.False(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(taskInt, listInt))
        Assert.True(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(taskInt, taskInt))
        Assert.True(
            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                taskStr,
                set.GetConstructed(
                    taskDef,
                    ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(TypeSymbol.String))
                )
            )
        )
        Assert.False(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(vectorArr, nonVectorArr))

        // Finding 5: handle-backed arrays and constructions containing arrays preserve vector vs non-vector & Nullable<V>.
        let listOfIntArr = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](vectorArr))
        let listOfNonVecArr = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](nonVectorArr))
        let nullableDateTimeArr = set.GetArray(NullableTypeSymbol.Get(dateTimeType))
        let listOfNullableDateTimeArr = set.GetConstructed(
            listDef,
            ImmutableArray.Create[TypeSymbol](nullableDateTimeArr)
        )
        Assert.True(MetadataTypeSymbolQueries.TryGetReflectionType(vectorArr, resolver, out var clrVectorArr))
        Assert.True(clrVectorArr.IsSZArray)
        Assert.True(MetadataTypeSymbolQueries.TryGetReflectionType(nonVectorArr, resolver, out var clrNonVecArr))
        Assert.True(clrNonVecArr.IsArray && !clrNonVecArr.IsSZArray)
        Assert.True(MetadataTypeSymbolQueries.TryGetReflectionType(listOfIntArr, resolver, out var clrListIntArr))
        Assert.True(clrListIntArr.GetGenericArguments()[0].IsSZArray)
        Assert.True(MetadataTypeSymbolQueries.TryGetReflectionType(listOfNonVecArr, resolver, out var clrListNonVecArr))
        Assert.True(
            clrListNonVecArr.GetGenericArguments()[0].IsArray && !clrListNonVecArr.GetGenericArguments()[0].IsSZArray
        )
        Assert.True(
            MetadataTypeSymbolQueries.TryGetReflectionType(
                listOfNullableDateTimeArr,
                resolver,
                out var clrListNullableDtArr
            )
        )
        let dtElem = clrListNullableDtArr.GetGenericArguments()[0].GetElementType()!!
        Assert.Equal("System.Nullable`1", dtElem.GetGenericTypeDefinition().FullName)
        Assert.Equal("System.DateTime", dtElem.GetGenericArguments()[0].FullName)

        // Finding 13: handle-backed ReadOnlySpan<char> exposes ToString().
        let readOnlySpanDef = RequireType(coreLib, "System.ReadOnlySpan`1")
        let readOnlySpanChar = set.GetConstructed(readOnlySpanDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Char))
        Assert.Null(readOnlySpanChar.ClrType)
        Assert.True(TypeSymbol.IsByRefLike(readOnlySpanChar))
        let rosToString = MetadataTypeSymbolQueries.FindParameterlessToString(readOnlySpanChar, resolver)
        Assert.NotNull(rosToString)
        Assert.Equal("ToString", rosToString!!.Name)

        let disposeMethod = MetadataTypeSymbolQueries.ResolveSyncEnumeratorDisposeMethod(disposableType, resolver)
        Assert.NotNull(disposeMethod)
        Assert.Equal("Dispose", disposeMethod!!.Name)
        Assert.Null(MetadataTypeSymbolQueries.ResolveSyncEnumeratorDisposeMethod(objectType, resolver))

        // Finding 9: handle-backed List[SourceType].Enumerator uses CompilationImportContext without throwing.
        let context = CompilationImportContext(set)
        let sourceItem = StructSymbol(
            "LocalListItem",
            ImmutableArray[FieldSymbol].Empty,
            Accessibility.Public,
            nil,
            "Test",
            false,
            false,
            false,
            ImmutableArray[ParameterSymbol].Empty,
            false,
            nil,
            nil
        )
        let listEnumeratorDef = RequireType(coreLib, "System.Collections.Generic.List`1+Enumerator")
        let sourceEnumerator = context.GetConstructed(listEnumeratorDef, ImmutableArray.Create[TypeSymbol](sourceItem))
        let sourceEnumDispose = MetadataTypeSymbolQueries.ResolveSyncEnumeratorDisposeMethod(sourceEnumerator, resolver)
        Assert.NotNull(sourceEnumDispose)
        Assert.Equal("Dispose", sourceEnumDispose!!.Name)

        Assert.True(MetadataTypeSymbolQueries.TryGetReflectionType(dateTimeType, resolver, out var resolvedDateTime))
        Assert.Equal("System.DateTime", resolvedDateTime.FullName)
    }

    @Fact
    func ReviewRegressions_DuplicateAssemblyMvid_ConstructedStaticOwner_PatternDispose_And_CanonicalBaseType() {
        using let fixtureA = CSharpFixture(
            "namespace N5144Review { public class Widget { public static int Tag = 1; public static int Ping() => 1; } }",
            assemblyName: "ReviewDupA5144"
        )
        using let fixtureB = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System.Runtime.CompilerServices;",
                    "namespace N5144Review {",
                    "    public class Widget { public static int Tag = 2; public static int Ping() => 2; }",
                    "    public class BaseGen<T> {}",
                    "    public class DerivedGen<T> : BaseGen<T> {}",
                    "    public ref struct RefPatternEnumerator { public void Dispose() {} }",
                    "    public struct ValuePatternEnumerator { public void Dispose() {} }",
                    "    public ref struct NonDisposableRefEnumerator {}",
                    "    public struct CustomAwaiter : INotifyCompletion {",
                    "        public bool IsCompleted => true;",
                    "        public void OnCompleted(System.Action continuation) {}",
                    "        public int GetResult() => 42;",
                    "    }",
                    "    public class CustomAwaitable { public CustomAwaiter GetAwaiter() => default; }",
                    "}"
                }
            ),
            assemblyName: "ReviewDupB5144"
        )
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixtureA.AssemblyPath, fixtureB.AssemblyPath})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let modA = set.FindModule("ReviewDupA5144")!!
        let modB = set.FindModule("ReviewDupB5144")!!

        // Finding 4: same-named N5144Review.Widget in two assemblies resolves strictly by declaring module MVID.
        let widgetA = RequireType(modA, "N5144Review.Widget")
        let widgetB = RequireType(modB, "N5144Review.Widget")
        Assert.True(MetadataTypeSymbolQueries.TryGetReflectionType(widgetA, resolver, out var clrWidgetA))
        Assert.True(MetadataTypeSymbolQueries.TryGetReflectionType(widgetB, resolver, out var clrWidgetB))
        Assert.Equal("ReviewDupA5144", clrWidgetA.Assembly.GetName().Name)
        Assert.Equal("ReviewDupB5144", clrWidgetB.Assembly.GetName().Name)
        Assert.NotEqual(clrWidgetA, clrWidgetB)

        // Finding 7: static member ownership checks BOTH declaring module MVID AND constructed generic arguments.
        let tagA = clrWidgetA.GetField("Tag", BindingFlags.Public | BindingFlags.Static)!!
        let pingA = clrWidgetA.GetMethod("Ping", BindingFlags.Public | BindingFlags.Static)!!
        Assert.True(MetadataTypeSymbolQueries.MatchesStaticImportedPropertyOrField(widgetA, "Tag", tagA))
        Assert.False(MetadataTypeSymbolQueries.MatchesStaticImportedPropertyOrField(widgetB, "Tag", tagA))
        Assert.True(
            MetadataTypeSymbolQueries.MatchesStaticImportedMethod(
                widgetA,
                pingA,
                (a MethodInfo, b MethodInfo) -> a.Equals(b)
            )
        )
        Assert.False(
            MetadataTypeSymbolQueries.MatchesStaticImportedMethod(
                widgetB,
                pingA,
                (a MethodInfo, b MethodInfo) -> a.Equals(b)
            )
        )

        let comparerDef = RequireType(coreLib, "System.Collections.Generic.Comparer`1")
        let comparerInt = set.GetConstructed(comparerDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let comparerStr = set.GetConstructed(comparerDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let comparerIntDefault = typeof(Comparer[int32]).GetProperty(
            "Default",
            BindingFlags.Public | BindingFlags.Static
        )!!
        Assert.True(
            MetadataTypeSymbolQueries.MatchesStaticImportedPropertyOrField(comparerInt, "Default", comparerIntDefault)
        )
        Assert.False(
            MetadataTypeSymbolQueries.MatchesStaticImportedPropertyOrField(comparerStr, "Default", comparerIntDefault)
        )

        // Finding 10: handle-backed value-type & ref-struct pattern Dispose() without IDisposable is preserved.
        let refPatternEnum = RequireType(modB, "N5144Review.RefPatternEnumerator")
        let valuePatternEnum = RequireType(modB, "N5144Review.ValuePatternEnumerator")
        let nonDisposableRefEnum = RequireType(modB, "N5144Review.NonDisposableRefEnumerator")
        let refDispose = MetadataTypeSymbolQueries.ResolveSyncEnumeratorDisposeMethod(refPatternEnum, resolver)
        let valDispose = MetadataTypeSymbolQueries.ResolveSyncEnumeratorDisposeMethod(valuePatternEnum, resolver)
        Assert.NotNull(refDispose)
        Assert.Equal("N5144Review.RefPatternEnumerator", refDispose!!.DeclaringType?.FullName)
        Assert.NotNull(valDispose)
        Assert.Equal("N5144Review.ValuePatternEnumerator", valDispose!!.DeclaringType?.FullName)
        Assert.Null(MetadataTypeSymbolQueries.ResolveSyncEnumeratorDisposeMethod(nonDisposableRefEnum, resolver))

        // Finding 1: custom awaitable in MLC-only referenced assembly resolves via MVID-qualified resolver bridge.
        let customAwaitable = RequireType(modB, "N5144Review.CustomAwaitable")
        let customShape = AwaitableShape.Resolve(customAwaitable, resolver)
        Assert.NotNull(customShape)
        Assert.Equal("N5144Review.CustomAwaiter", customShape!!.AwaiterType.FullName)
        Assert.Equal("System.Int32", customShape!!.ResultType.FullName)

        // Finding 12: compilation-owned DerivedGen[Source].BaseType reuses originating CompilationImportContext.
        let context = CompilationImportContext(set)
        let baseDef = RequireType(modB, "N5144Review.BaseGen`1")
        let derivedDef = RequireType(modB, "N5144Review.DerivedGen`1")
        let sourceArg = StructSymbol(
            "LocalArg",
            ImmutableArray[FieldSymbol].Empty,
            Accessibility.Public,
            nil,
            "Test",
            false,
            false,
            false,
            ImmutableArray[ParameterSymbol].Empty,
            false,
            nil,
            nil
        )
        let derivedOfSource = context.GetConstructed(derivedDef, ImmutableArray.Create[TypeSymbol](sourceArg))
        let canonicalBase = context.GetConstructed(baseDef, ImmutableArray.Create[TypeSymbol](sourceArg))
        let firstBase = derivedOfSource.BaseType
        let secondBase = derivedOfSource.BaseType
        Assert.NotNull(firstBase)
        Assert.Same(firstBase, secondBase)
        Assert.Same(canonicalBase, firstBase)

        // Round-2 Finding 2: reference-nullable handle-backed `Widget?` unwraps to `Widget` in reflection bridging
        // and static-owner matching, while value-type `DateTime?` / `int32?` stays `Nullable<V>`.
        let taskDef = RequireType(coreLib, "System.Threading.Tasks.Task`1")
        let dateTimeType = RequireType(coreLib, "System.DateTime")
        let nullableWidget = NullableTypeSymbol.Get(widgetA)
        let nullableDateTime = NullableTypeSymbol.Get(dateTimeType)
        let taskOfNullableWidget = set.GetConstructed(taskDef, ImmutableArray.Create[TypeSymbol](nullableWidget))
        let taskOfNullableDateTime = set.GetConstructed(taskDef, ImmutableArray.Create[TypeSymbol](nullableDateTime))

        Assert.True(
            MetadataTypeSymbolQueries.TryGetReflectionType(taskOfNullableWidget, resolver, out var clrTaskWidget)
        )
        Assert.Equal("N5144Review.Widget", clrTaskWidget.GetGenericArguments()[0].FullName)
        Assert.Equal("ReviewDupA5144", clrTaskWidget.GetGenericArguments()[0].Assembly.GetName().Name)
        let resolvedWidgetTaskShape = AwaitableShape.Resolve(taskOfNullableWidget, resolver)
        Assert.NotNull(resolvedWidgetTaskShape)
        Assert.Equal("N5144Review.Widget", resolvedWidgetTaskShape!!.ResultType.FullName)

        Assert.True(
            MetadataTypeSymbolQueries.TryGetReflectionType(taskOfNullableDateTime, resolver, out var clrTaskDateTime)
        )
        let dtTaskArg = clrTaskDateTime.GetGenericArguments()[0]
        Assert.Equal("System.Nullable`1", dtTaskArg.GetGenericTypeDefinition().FullName)
        Assert.Equal("System.DateTime", dtTaskArg.GetGenericArguments()[0].FullName)

        let comparerNullableWidget = set.GetConstructed(comparerDef, ImmutableArray.Create[TypeSymbol](nullableWidget))
        Assert.True(resolver.TryResolveMetadataType(comparerDef, out var comparerOpenClr))
        let clrComparerWidget = comparerOpenClr.MakeGenericType(clrWidgetA)
        let clrComparerWidgetDefault = clrComparerWidget.GetProperty(
            "Default",
            BindingFlags.Public | BindingFlags.Static
        )!!
        Assert.True(
            MetadataTypeSymbolQueries.MatchesStaticImportedPropertyOrField(
                comparerNullableWidget,
                "Default",
                clrComparerWidgetDefault
            )
        )
        let comparerNullableInt = set.GetConstructed(
            comparerDef,
            ImmutableArray.Create[TypeSymbol](NullableTypeSymbol.Get(TypeSymbol.Int32))
        )
        Assert.False(
            MetadataTypeSymbolQueries.MatchesStaticImportedPropertyOrField(
                comparerNullableInt,
                "Default",
                comparerIntDefault
            )
        )
    }

    @Fact
    func Round2_HandleBacked_SymbolicAwaiters_PreserveSubstitutedTypes_ThroughLoweringAndMemberRefEmit() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let context = CompilationImportContext(set)

        let tree = SyntaxTree.Parse("package P\nstruct LocalPayload { var X int32 }\nfunc Main() {}\n")
        let compilation = Compilation(resolver, tree)
        let localPayload = compilation.BoundProgram.Structs.Single((s StructSymbol) -> s.Name == "LocalPayload")
        let sourceTp = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None){
            IsMethodTypeParameter = true
        }

        let taskDef = RequireType(coreLib, "System.Threading.Tasks.Task`1")
        let valueTaskDef = RequireType(coreLib, "System.Threading.Tasks.ValueTask`1")
        let taskOfTp = context.GetConstructed(taskDef, ImmutableArray.Create[TypeSymbol](sourceTp))
        let valueTaskOfLocal = context.GetConstructed(valueTaskDef, ImmutableArray.Create[TypeSymbol](localPayload))

        // ExpressionBinder.TryGetAwaiterTypeSymbol now preserves substituted handle-backed awaiters.
        let taskAwaiterSym = Assert.IsType[ConstructedMetadataTypeSymbol](
            ExpressionBinder.TryGetAwaiterTypeSymbol(taskOfTp)
        )
        Assert.Equal("System.Runtime.CompilerServices.TaskAwaiter`1", taskAwaiterSym.Definition.FullName)
        Assert.Same(sourceTp, taskAwaiterSym.TypeArguments[0])

        let vtAwaiterSym = Assert.IsType[ConstructedMetadataTypeSymbol](
            ExpressionBinder.TryGetAwaiterTypeSymbol(valueTaskOfLocal)
        )
        Assert.Equal("System.Runtime.CompilerServices.ValueTaskAwaiter`1", vtAwaiterSym.Definition.FullName)
        Assert.Same(localPayload, vtAwaiterSym.TypeArguments[0])

        // AwaitableShape.Resolve carries SubstitutedAwaiterType even when BoundAwaitExpression.AwaiterTypeSymbol is nil.
        let taskShape = AwaitableShape.Resolve(taskOfTp, resolver)
        let vtShape = AwaitableShape.Resolve(valueTaskOfLocal, resolver)
        Assert.NotNull(taskShape)
        Assert.NotNull(vtShape)
        let resolvedTaskAwaiter = Assert.IsType[ConstructedMetadataTypeSymbol](taskShape!!.SubstitutedAwaiterType)
        Assert.Same(sourceTp, resolvedTaskAwaiter.TypeArguments[0])
        let resolvedVtAwaiter = Assert.IsType[ConstructedMetadataTypeSymbol](vtShape!!.SubstitutedAwaiterType)
        Assert.Same(localPayload, resolvedVtAwaiter.TypeArguments[0])

        // State-machine lowering keeps distinct substituted awaiter fields (never object-erased).
        let awaitTask = BoundAwaitExpression(nil, BoundDefaultExpression(nil, taskOfTp), sourceTp)
        let awaitVt = BoundAwaitExpression(nil, BoundDefaultExpression(nil, valueTaskOfLocal), localPayload)
        let body = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundExpressionStatement(nil, awaitTask),
                BoundExpressionStatement(nil, awaitVt)
            )
        )
        let kickoff = FunctionSymbol("Run", ImmutableArray[ParameterSymbol].Empty, TypeSymbol.Void){
            IsAsync = true,
            TypeParameters = ImmutableArray.Create(sourceTp)
        }
        Assert.True(TypeSymbol.ContainsTypeParameter(taskAwaiterSym))
        let plan = AsyncStateMachineRewriter.RewriteSingle(kickoff, body, resolver, "P")
        Assert.NotNull(plan)
        let awaiterFields = plan!!
            .StateMachine
            .Fields
            .Where((f FieldSymbol) -> f.Type is ConstructedMetadataTypeSymbol)
            .ToList()
        Assert.Equal(2, awaiterFields.Count)
        Assert.Contains(
            awaiterFields,
            (f FieldSymbol) -> f.Type is ConstructedMetadataTypeSymbol c &&
                c.Definition.FullName == "System.Runtime.CompilerServices.TaskAwaiter`1" &&
                object.ReferenceEquals(c.TypeArguments[0], sourceTp)
        )
        Assert.Contains(
            awaiterFields,
            (f FieldSymbol) -> f.Type is ConstructedMetadataTypeSymbol c &&
                c.Definition.FullName == "System.Runtime.CompilerServices.ValueTaskAwaiter`1" &&
                object.ReferenceEquals(c.TypeArguments[0], localPayload)
        )

        let moveNext = MoveNextBodyRewriter.Build(plan)
        Assert.NotNull(moveNext)
        let rewrittenCalls = moveNext.Body.Descendants().OfType[BoundImportedInstanceCallExpression]().ToList()
        Assert.Contains(
            rewrittenCalls,
            (c BoundImportedInstanceCallExpression) -> c.Method.Name == "GetAwaiter" &&
                (
                    object.ReferenceEquals(c.Receiver.Type.StripToBareShape(), valueTaskOfLocal) ||
                        (
                            c.Receiver is BoundAddressOfExpression addr && object.ReferenceEquals(
                                addr.Operand.Type.StripToBareShape(),
                                valueTaskOfLocal
                            )
                        )
                )
        )
        Assert.Contains(
            rewrittenCalls,
            (c BoundImportedInstanceCallExpression) -> c.Method.Name == "GetResult" &&
                c.Receiver is BoundAddressOfExpression addr &&
                addr.Operand.Type is ConstructedMetadataTypeSymbol cmt &&
                cmt.Definition.FullName == "System.Runtime.CompilerServices.ValueTaskAwaiter`1" &&
                object.ReferenceEquals(cmt.TypeArguments[0], localPayload)
        )

        // Emit-level verification: ImportedMemberRefFactory rebinds handle-backed ValueTask[LocalPayload],
        // ValueTaskAwaiter[LocalPayload], Task[T], and TaskAwaiter[T] onto TypeSpec parents referencing
        // the actual substituted type argument (not System.Object).
        Assert.True(
            ImportedMemberRefFactory.TryNormalizeToSymbolicContainer(
                valueTaskOfLocal,
                out var normVtDef,
                out var normVtArgs,
                resolver
            )
        )
        Assert.Equal("System.Threading.Tasks.ValueTask`1", normVtDef.FullName)
        Assert.Same(localPayload, normVtArgs[0])

        let rme = ReflectionMetadataEmitter(compilation.BoundProgram, resolver, "Round2EmitTest", metadataOnly: false)
        let localPayloadDef = rme
            .emitCtx
            .Metadata
            .AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.SequentialLayout | TypeAttributes.Sealed,
                rme.emitCtx.Metadata.GetOrAddString("P"),
                rme.emitCtx.Metadata.GetOrAddString("LocalPayload"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
        rme.cache.StructTypeDefs[localPayload] = localPayloadDef
        let erasedVtGetAwaiterRef = rme.memberRefs.GetMethodEntityHandle(vtShape!!.GetAwaiterMethod)
        let erasedVtGetResultRef = rme.memberRefs.GetMethodEntityHandle(vtShape!!.GetResultMethod)
        let erasedTaskGetAwaiterRef = rme.memberRefs.GetMethodEntityHandle(taskShape!!.GetAwaiterMethod)
        let erasedTaskGetResultRef = rme.memberRefs.GetMethodEntityHandle(taskShape!!.GetResultMethod)
        let typeSpecsBefore = rme.emitCtx.Metadata.GetRowCount(TableIndex.TypeSpec)
        let getAwaiterRef = rme.memberRefs.GetMethodEntityHandle(vtShape!!.GetAwaiterMethod, valueTaskOfLocal)
        let getResultRef = rme.memberRefs.GetMethodEntityHandle(vtShape!!.GetResultMethod, vtAwaiterSym)
        let taskGetAwaiterRef = rme.memberRefs.GetMethodEntityHandle(taskShape!!.GetAwaiterMethod, taskOfTp)
        let taskGetResultRef = rme.memberRefs.GetMethodEntityHandle(taskShape!!.GetResultMethod, taskAwaiterSym)
        Assert.False(getAwaiterRef.IsNil)
        Assert.False(getResultRef.IsNil)
        Assert.False(taskGetAwaiterRef.IsNil)
        Assert.False(taskGetResultRef.IsNil)
        // None of the 4 MemberRefs may alias the object-erased MemberRefs for ValueTask<object>/Task<object>.
        Assert.NotEqual(erasedVtGetAwaiterRef, getAwaiterRef)
        Assert.NotEqual(erasedVtGetResultRef, getResultRef)
        Assert.NotEqual(erasedTaskGetAwaiterRef, taskGetAwaiterRef)
        Assert.NotEqual(erasedTaskGetResultRef, taskGetResultRef)
        // All 4 MemberRefs must emit distinct TypeSpecs (ValueTask<LocalPayload>, ValueTaskAwaiter<LocalPayload>,
        // Task<!!0>, TaskAwaiter<!!0>) beyond the object-erased baseline.
        Assert.Equal(typeSpecsBefore + 4, rme.emitCtx.Metadata.GetRowCount(TableIndex.TypeSpec))
    }

    @Fact
    func Round2_MetadataFunctionPointer_Equivalence_Distinguishes_CallingConventions_And_HeaderBits() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let callConvCdecl = RequireType(coreLib, "System.Runtime.CompilerServices.CallConvCdecl")
        let callConvStdcall = RequireType(coreLib, "System.Runtime.CompilerServices.CallConvStdcall")
        let retCdecl = set.GetModified(
            TypeSymbol.Int32,
            ImmutableArray.Create(MetadataCustomModifier(callConvCdecl, isRequired: false))
        )
        let retStdcall = set.GetModified(
            TypeSymbol.Int32,
            ImmutableArray.Create(MetadataCustomModifier(callConvStdcall, isRequired: false))
        )

        let unmanagedHeader = SignatureHeader(
            SignatureKind.Method,
            SignatureCallingConvention.Unmanaged,
            SignatureAttributes.None
        )
        let fpCdeclA = set.GetFunctionPointer(unmanagedHeader, 0, retCdecl, ImmutableArray[TypeSymbol].Empty)
        let fpCdeclB = MetadataFunctionPointerTypeSymbol(
            unmanagedHeader,
            0,
            retCdecl,
            ImmutableArray[TypeSymbol].Empty,
            ownerImageSet: set
        )
        let fpStdcall = set.GetFunctionPointer(unmanagedHeader, 0, retStdcall, ImmutableArray[TypeSymbol].Empty)

        Assert.True(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(fpCdeclA, fpCdeclB))
        Assert.False(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(fpCdeclA, fpStdcall))

        let staticDefaultHeader = SignatureHeader(
            SignatureKind.Method,
            SignatureCallingConvention.Default,
            SignatureAttributes.None
        )
        let instanceDefaultHeader = SignatureHeader(
            SignatureKind.Method,
            SignatureCallingConvention.Default,
            SignatureAttributes.Instance
        )
        let fpStatic = set.GetFunctionPointer(
            staticDefaultHeader,
            0,
            TypeSymbol.Int32,
            ImmutableArray[TypeSymbol].Empty
        )
        let fpInstance = set.GetFunctionPointer(
            instanceDefaultHeader,
            0,
            TypeSymbol.Int32,
            ImmutableArray[TypeSymbol].Empty
        )
        Assert.False(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(fpStatic, fpInstance))
    }

    @Fact
    func Round3_AsyncIterator_AwaitOnCompletedMarker_Preserves_SubstitutedAwaiterType() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let context = CompilationImportContext(set)

        let tree = SyntaxTree.Parse("package P\nstruct LocalPayload { var A int32 }\nfunc Main() {}\n")
        let compilation = Compilation(resolver, tree)
        let localPayload = compilation.BoundProgram.Structs.Single((s StructSymbol) -> s.Name == "LocalPayload")
        let valueTaskDef = RequireType(coreLib, "System.Threading.Tasks.ValueTask`1")
        let vt = context.GetConstructed(valueTaskDef, ImmutableArray.Create[TypeSymbol](localPayload))

        let pkg = PackageSymbol("P", declaration: nil)
        let asyncEnumerableType = TypeSymbol.FromClrType(typeof(IAsyncEnumerable[int32]))
        let function = FunctionSymbol(
            "singleAwait",
            ImmutableArray[ParameterSymbol].Empty,
            asyncEnumerableType,
            $package: pkg
        )
        let body = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundExpressionStatement(nil, BoundAwaitExpression(nil, BoundDefaultExpression(nil, vt), localPayload)),
                BoundYieldStatement(nil, BoundLiteralExpression(nil, 1))
            )
        )
        let functions = ImmutableDictionary.CreateBuilder[FunctionSymbol, BoundBlockStatement]()
        functions.Add(function, body)
        let program = BoundProgram(
            pkg,
            ImmutableArray.Create(pkg),
            ImmutableArray[Diagnostic].Empty,
            functions.ToImmutable(),
            entryPoint: nil,
            statement: BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty),
            structs: ImmutableArray.Create(localPayload),
            interfaces: ImmutableArray[InterfaceSymbol].Empty
        )

        let plan = Assert.Single(AsyncIteratorRewriter.Rewrite(program, resolver).Plans)
        let stateField = FieldSymbol("<>1__state", TypeSymbol.Int32, Accessibility.Public)
        let currentField = FieldSymbol("<>2__current", TypeSymbol.Int32, Accessibility.Public)
        let promiseField = FieldSymbol(
            "<>v__promiseOfValueOrEnd",
            TypeSymbol.FromClrType(typeof(System.Threading.Tasks.Sources.ManualResetValueTaskSourceCore[bool])),
            Accessibility.Public
        )
        let disposeModeField = FieldSymbol("<>w__disposeMode", TypeSymbol.Bool, Accessibility.Public)
        let disposeExceptionField = FieldSymbol(
            "<>x__disposeException",
            TypeSymbol.FromClrType(typeof(Exception)),
            Accessibility.Public
        )
        let builderField = FieldSymbol(
            "<>t__builder",
            TypeSymbol.FromClrType(typeof(System.Runtime.CompilerServices.AsyncIteratorMethodBuilder)),
            Accessibility.Public
        )
        let awaiterField = FieldSymbol("<>u__1", plan.AwaiterTypes[0].FieldType, Accessibility.Public)
        let smClass = StructSymbol(
            name: "<singleAwait>d__1",
            fields: ImmutableArray.Create(
                stateField,
                currentField,
                promiseField,
                disposeModeField,
                disposeExceptionField,
                builderField,
                awaiterField
            ),
            accessibility: Accessibility.Internal,
            declaration: nil,
            packageName: "P",
            isData: false,
            isInline: false,
            isClass: true
        )
        let moveNextBody = AsyncIteratorMoveNextBodyBuilder.Build(
            plan,
            smClass,
            ParameterSymbol("this", cast[TypeSymbol](smClass)),
            stateField,
            currentField,
            promiseField,
            disposeModeField,
            disposeExceptionField,
            builderField,
            Dictionary[VariableSymbol, FieldSymbol](),
            Dictionary[Type, FieldSymbol]{[plan.AwaiterTypes[0].PoolKey] = awaiterField}
        )
        let marker = Assert.Single(moveNextBody.Descendants().OfType[BoundStateMachineAwaitOnCompleted]())
        let markerType = Assert.IsType[ConstructedMetadataTypeSymbol](marker.AwaiterTypeSymbol)
        Assert.Equal("System.Runtime.CompilerServices.ValueTaskAwaiter`1", markerType.Definition.FullName)
        Assert.Same(localPayload, markerType.TypeArguments[0])
    }

    @Fact
    func Round3_AsyncIterator_DistinctHandleBackedValueTaskAwaiters_Use_DistinctPoolFields() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let context = CompilationImportContext(set)

        let tree = SyntaxTree.Parse(
            "package P\nstruct LocalA { var A int32 }\nstruct LocalB { var B int64 }\nfunc Main() {}\n"
        )
        let compilation = Compilation(resolver, tree)
        let localA = compilation.BoundProgram.Structs.Single((s StructSymbol) -> s.Name == "LocalA")
        let localB = compilation.BoundProgram.Structs.Single((s StructSymbol) -> s.Name == "LocalB")

        let valueTaskDef = RequireType(coreLib, "System.Threading.Tasks.ValueTask`1")
        let vtA = context.GetConstructed(valueTaskDef, ImmutableArray.Create[TypeSymbol](localA))
        let vtB = context.GetConstructed(valueTaskDef, ImmutableArray.Create[TypeSymbol](localB))

        let pkg = PackageSymbol("P", declaration: nil)
        let asyncEnumerableType = TypeSymbol.FromClrType(typeof(IAsyncEnumerable[int32]))
        let function = FunctionSymbol("gen", ImmutableArray[ParameterSymbol].Empty, asyncEnumerableType, $package: pkg)
        let awaitA = BoundAwaitExpression(nil, BoundDefaultExpression(nil, vtA), localA)
        let awaitB = BoundAwaitExpression(nil, BoundDefaultExpression(nil, vtB), localB)
        let body = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundExpressionStatement(nil, awaitA),
                BoundExpressionStatement(nil, awaitB),
                BoundYieldStatement(nil, BoundLiteralExpression(nil, 1))
            )
        )
        let functions = ImmutableDictionary.CreateBuilder[FunctionSymbol, BoundBlockStatement]()
        functions.Add(function, body)
        let program = BoundProgram(
            pkg,
            ImmutableArray.Create(pkg),
            ImmutableArray[Diagnostic].Empty,
            functions.ToImmutable(),
            entryPoint: nil,
            statement: BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty),
            structs: ImmutableArray.Create(localA, localB),
            interfaces: ImmutableArray[InterfaceSymbol].Empty
        )

        let plan = Assert.Single(AsyncIteratorRewriter.Rewrite(program, resolver).Plans)
        Assert.Equal(2, plan.AwaiterTypes.Length)
        let awaiterTypeA = Assert.IsType[ConstructedMetadataTypeSymbol](plan.AwaiterTypes[0].FieldType)
        let awaiterTypeB = Assert.IsType[ConstructedMetadataTypeSymbol](plan.AwaiterTypes[1].FieldType)
        Assert.Same(localA, awaiterTypeA.TypeArguments[0])
        Assert.Same(localB, awaiterTypeB.TypeArguments[0])

        let stateField = FieldSymbol("<>1__state", TypeSymbol.Int32, Accessibility.Public)
        let currentField = FieldSymbol("<>2__current", TypeSymbol.Int32, Accessibility.Public)
        let promiseField = FieldSymbol(
            "<>v__promiseOfValueOrEnd",
            TypeSymbol.FromClrType(typeof(System.Threading.Tasks.Sources.ManualResetValueTaskSourceCore[bool])),
            Accessibility.Public
        )
        let disposeModeField = FieldSymbol("<>w__disposeMode", TypeSymbol.Bool, Accessibility.Public)
        let disposeExceptionField = FieldSymbol(
            "<>x__disposeException",
            TypeSymbol.FromClrType(typeof(Exception)),
            Accessibility.Public
        )
        let builderField = FieldSymbol(
            "<>t__builder",
            TypeSymbol.FromClrType(typeof(System.Runtime.CompilerServices.AsyncIteratorMethodBuilder)),
            Accessibility.Public
        )
        let fieldBuilder = ImmutableArray.CreateBuilder[FieldSymbol]()
        fieldBuilder.Add(stateField)
        fieldBuilder.Add(currentField)
        fieldBuilder.Add(promiseField)
        fieldBuilder.Add(disposeModeField)
        fieldBuilder.Add(disposeExceptionField)
        fieldBuilder.Add(builderField)
        let awaiterPoolFields = Dictionary[Type, FieldSymbol]()
        let awaiterFields = List[FieldSymbol]()
        var ordinal = 1
        for (poolKey, fieldType) in plan.AwaiterTypes {
            let field = FieldSymbol("<>u__" + ordinal++.ToString(), fieldType, Accessibility.Public)
            fieldBuilder.Add(field)
            awaiterFields.Add(field)
            awaiterPoolFields[poolKey] = field
        }
        let smClass = StructSymbol(
            name: "<gen>d__1",
            fields: fieldBuilder.ToImmutable(),
            accessibility: Accessibility.Internal,
            declaration: nil,
            packageName: "P",
            isData: false,
            isInline: false,
            isClass: true
        )
        let moveNextBody = AsyncIteratorMoveNextBodyBuilder.Build(
            plan,
            smClass,
            ParameterSymbol("this", cast[TypeSymbol](smClass)),
            stateField,
            currentField,
            promiseField,
            disposeModeField,
            disposeExceptionField,
            builderField,
            Dictionary[VariableSymbol, FieldSymbol](),
            awaiterPoolFields
        )

        let assignedAwaiterFields = moveNextBody
            .Descendants()
            .OfType[BoundFieldAssignmentExpression]()
            .Select((a BoundFieldAssignmentExpression) -> a.Field)
            .Where((f FieldSymbol) -> f.Name.StartsWith("<>u__", StringComparison.Ordinal))
            .Distinct()
            .ToList()
        Assert.Equal(2, assignedAwaiterFields.Count)
        Assert.Contains(awaiterFields[0], assignedAwaiterFields)
        Assert.Contains(awaiterFields[1], assignedAwaiterFields)
    }

    @Fact
    func Round3_MetadataModifiedPrimitive_Resolves_Directly_And_Inside_Arrays_And_Generics() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{typeof(object).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let isVolatile = RequireType(coreLib, "System.Runtime.CompilerServices.IsVolatile")
        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let modInt32 = set.GetModified(
            TypeSymbol.Int32,
            ImmutableArray.Create(MetadataCustomModifier(isVolatile, isRequired: true))
        )
        let modInt32Arr = set.GetArray(modInt32)
        let listOfModInt32 = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](modInt32))

        Assert.True(MetadataTypeSymbolQueries.TryGetReflectionType(modInt32, resolver, out var clrModInt))
        Assert.Equal("System.Int32", clrModInt.FullName)
        Assert.True(MetadataTypeSymbolQueries.TryGetReflectionType(modInt32Arr, resolver, out var clrModIntArr))
        Assert.True(clrModIntArr.IsSZArray)
        Assert.Equal("System.Int32", clrModIntArr.GetElementType()!!.FullName)
        Assert.True(MetadataTypeSymbolQueries.TryGetReflectionType(listOfModInt32, resolver, out var clrListModInt))
        Assert.Equal("System.Int32", clrListModInt.GetGenericArguments()[0].FullName)
    }

    @Fact
    func Round3_WithReferences_NonVectorRank1Array_Preserved_In_GenericArgument() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{typeof(object).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let nonVecInt32 = set.GetNonVectorArray(TypeSymbol.Int32)
        let listOfNonVecInt32 = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](nonVecInt32))
        Assert.True(MetadataTypeSymbolQueries.TryGetReflectionType(listOfNonVecInt32, resolver, out var clrListNonVec))
        let arg = clrListNonVec.GetGenericArguments()[0]
        Assert.True(arg.IsArray)
        Assert.Equal(1, arg.GetArrayRank())
        Assert.False(arg.IsSZArray)
        Assert.Equal("System.Int32", arg.GetElementType()!!.FullName)
    }

    @Fact
    func Round4_WithReferences_AsyncBuilder_And_RuntimeAsyncPlan_Preserve_NonVectorRank1Array_ReturnType() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{typeof(object).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let nonVecInt32 = set.GetNonVectorArray(TypeSymbol.Int32)
        let listOfNonVecInt32 = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](nonVecInt32))

        let kickoff = FunctionSymbol("GetMatrix", ImmutableArray[ParameterSymbol].Empty, listOfNonVecInt32){
            IsAsync = true
        }
        let body = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundReturnStatement(nil, BoundDefaultExpression(nil, listOfNonVecInt32))
            )
        )
        let plan = AsyncStateMachineRewriter.RewriteSingle(kickoff, body, resolver, "P")
        Assert.NotNull(plan)
        let builderArg = plan!!.StateMachine.BuilderInfo.BuilderType.GetGenericArguments()[0]
        let builderListArg = builderArg.GetGenericArguments()[0]
        Assert.True(builderListArg.IsArray)
        Assert.Equal(1, builderListArg.GetArrayRank())
        Assert.False(builderListArg.IsSZArray)

        let runtimePlan = RuntimeAsyncMethodPlan.TryCreate(kickoff, body, resolver)
        Assert.NotNull(runtimePlan)
        let taskListArg = runtimePlan!!.TaskClrType.GetGenericArguments()[0].GetGenericArguments()[0]
        Assert.True(taskListArg.IsArray)
        Assert.Equal(1, taskListArg.GetArrayRank())
        Assert.False(taskListArg.IsSZArray)
    }

    @Fact
    func Round4_MetadataModifiedValueNullable_Resolves_To_NullableT_Standalone_InArray_And_InGeneric() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{typeof(object).Assembly.Location})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let isVolatile = RequireType(coreLib, "System.Runtime.CompilerServices.IsVolatile")
        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let nullableInt32 = NullableTypeSymbol.Get(TypeSymbol.Int32)
        let modNullableInt32 = set.GetModified(
            nullableInt32,
            ImmutableArray.Create(MetadataCustomModifier(isVolatile, isRequired: true))
        )
        let modNullableInt32Arr = set.GetArray(modNullableInt32)
        let listOfModNullableInt32 = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](modNullableInt32))

        Assert.True(MetadataTypeSymbolQueries.TryGetReflectionType(modNullableInt32, resolver, out var clrModNullable))
        Assert.Equal("System.Nullable`1", clrModNullable.GetGenericTypeDefinition().FullName)
        Assert.Equal("System.Int32", clrModNullable.GetGenericArguments()[0].FullName)

        Assert.True(
            MetadataTypeSymbolQueries.TryGetReflectionType(modNullableInt32Arr, resolver, out var clrModNullableArr)
        )
        Assert.True(clrModNullableArr.IsSZArray)
        let arrElem = clrModNullableArr.GetElementType()!!
        Assert.Equal("System.Nullable`1", arrElem.GetGenericTypeDefinition().FullName)
        Assert.Equal("System.Int32", arrElem.GetGenericArguments()[0].FullName)

        Assert.True(
            MetadataTypeSymbolQueries.TryGetReflectionType(listOfModNullableInt32, resolver, out var clrListModNullable)
        )
        let listArg = clrListModNullable.GetGenericArguments()[0]
        Assert.Equal("System.Nullable`1", listArg.GetGenericTypeDefinition().FullName)
        Assert.Equal("System.Int32", listArg.GetGenericArguments()[0].FullName)

        // Round-6 Finding 1: modified int32? and unmodified int32? are runtime-equivalent in both operand orders.
        Assert.True(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(modNullableInt32, nullableInt32))
        Assert.True(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(nullableInt32, modNullableInt32))
        Assert.False(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(modNullableInt32, TypeSymbol.Int32))
    }

    @Fact
    func Round5_ReferenceOnlyGenericAwaiter_ReturningSourceStruct_SubstitutesReturnWithoutUnboxAny() {
        using let fixture = CSharpFixture(
            "using System;\n" +
                "using System.Runtime.CompilerServices;\n" +
                "namespace N5144RefOnly {\n" +
                "  public struct RefOnlyAwaiter<T> : ICriticalNotifyCompletion {\n" +
                "    public bool IsCompleted => true;\n" +
                "    public T Current => default!;\n" +
                "    public T GetResult() => default!;\n" +
                "    public void OnCompleted(Action continuation) {}\n" +
                "    public void UnsafeOnCompleted(Action continuation) {}\n" +
                "  }\n" +
                "  public struct RefOnlyAwaitable<T> {\n" +
                "    public RefOnlyAwaiter<T> GetAwaiter() => default;\n" +
                "  }\n" +
                "}\n",
            assemblyName: "RefOnlyAwaiter5144"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let refOnlyMod = set.FindModule("RefOnlyAwaiter5144")!!
        let context = CompilationImportContext(set)

        let tree = SyntaxTree.Parse("package P\nstruct LocalPayload { var X int32 }\nfunc Main() {}\n")
        let compilation = Compilation(resolver, tree)
        let localPayload = compilation.BoundProgram.Structs.Single((s StructSymbol) -> s.Name == "LocalPayload")
        let pkg = compilation.BoundProgram.Packages.Single((p PackageSymbol) -> p.Name == "P")

        let awaitableDef = RequireType(refOnlyMod, "N5144RefOnly.RefOnlyAwaitable`1")
        let awaitableOfLocal = context.GetConstructed(awaitableDef, ImmutableArray.Create[TypeSymbol](localPayload))

        let resolvedShape = AwaitableShape.Resolve(awaitableOfLocal, resolver)
        Assert.NotNull(resolvedShape)
        let shape = resolvedShape!!
        let awaiterSym = Assert.IsType[ConstructedMetadataTypeSymbol](shape.SubstitutedAwaiterType)
        Assert.Equal("N5144RefOnly.RefOnlyAwaiter`1", awaiterSym.Definition.FullName)
        Assert.Same(localPayload, awaiterSym.TypeArguments[0])

        // End-to-end emit: lower an async function awaiting RefOnlyAwaitable[LocalPayload] and emit the PE.
        // MoveNext must NOT emit `unbox.any LocalPayload` (0xA5) after calling RefOnlyAwaiter<LocalPayload>.GetResult().
        let kickoff = FunctionSymbol("RunAsync", ImmutableArray[ParameterSymbol].Empty, localPayload, $package: pkg){
            IsAsync = true
        }
        let kickoffBody = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundReturnStatement(
                    nil,
                    BoundAwaitExpression(nil, BoundDefaultExpression(nil, awaitableOfLocal), localPayload)
                )
            )
        )
        let functions = ImmutableDictionary.CreateBuilder[FunctionSymbol, BoundBlockStatement]()
        functions.Add(kickoff, kickoffBody)
        let program = BoundProgram(
            pkg,
            ImmutableArray.Create(pkg),
            ImmutableArray[Diagnostic].Empty,
            functions.ToImmutable(),
            entryPoint: nil,
            statement: BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty),
            structs: ImmutableArray.Create(localPayload),
            interfaces: ImmutableArray[InterfaceSymbol].Empty
        )
        let asyncResult = AsyncStateMachineRewriter.Rewrite(program, resolver)
        Assert.Single(asyncResult.StateMachines)
        using let peStream = MemoryStream()
        ReflectionMetadataEmitter.Emit(
            program,
            peStream,
            references: resolver,
            assemblyName: "Round5RefOnlyEmit",
            asyncRewriteResult: asyncResult
        )
        peStream.Position = 0
        using let peReader = PEReader(peStream)
        let md = peReader.GetMetadataReader()
        var localPayloadToken int32 = 0
        for tdHandle in md.TypeDefinitions {
            let td = md.GetTypeDefinition(tdHandle)
            if md.GetString(td.Name) == "LocalPayload" {
                localPayloadToken = MetadataTokens.GetToken(tdHandle)
                break
            }
        }
        Assert.NotEqual(0, localPayloadToken)
        let tokenBytes = BitConverter.GetBytes(localPayloadToken)
        var checkedMoveNext = false
        for mdHandle in md.MethodDefinitions {
            let methodDef = md.GetMethodDefinition(mdHandle)
            if md.GetString(methodDef.Name) == "MoveNext" && methodDef.RelativeVirtualAddress != 0 {
                checkedMoveNext = true
                let il = peReader.GetMethodBody(methodDef.RelativeVirtualAddress).GetILBytes()!!
                var foundUnboxAny = false
                for var i = 0; i + 4 < il.Length; i++ {
                    if il[i] == uint8(ILOpCode.Unbox_any) &&
                        il[i + 1] == tokenBytes[0] &&
                        il[i + 2] == tokenBytes[1] &&
                        il[i + 3] == tokenBytes[2] &&
                        il[i + 4] == tokenBytes[3] {
                        foundUnboxAny = true
                        break
                    }
                }
                Assert.False(
                    foundUnboxAny,
                    "MoveNext emitted spurious unbox.any LocalPayload for reference-only awaiter"
                )
            }
        }
        Assert.True(checkedMoveNext)

        // Verify UserTokenResolver forwards emitCtx.References for both GetResult() and Current.
        let rme = ReflectionMetadataEmitter(
            compilation.BoundProgram,
            resolver,
            "Round5RefOnlyTest",
            metadataOnly: false
        )
        Assert.True(
            rme.userTokens.TryGetSymbolicSubstitutedInstanceMethodReturn(
                awaiterSym,
                shape.GetResultMethod,
                out var substitutedMethodRet
            )
        )
        Assert.Same(localPayload, substitutedMethodRet)
        let currentProp = shape.AwaiterType.GetProperty("Current")!!
        Assert.True(
            rme.userTokens.TryGetSymbolicSubstitutedPropertyReturn(awaiterSym, currentProp, out var substitutedPropRet)
        )
        Assert.Same(localPayload, substitutedPropRet)
    }

    @Fact
    func Round5_HostBacked_ConstrainedGenericAwaitable_StructAndInterfaceConstraints_LowerCleanly() {
        using let fixture = CSharpFixture(
            "using System;\n" +
                "using System.Runtime.CompilerServices;\n" +
                "namespace N5144Constrained {\n" +
                "  public struct StructAwaiter<T> : ICriticalNotifyCompletion where T : struct {\n" +
                "    public bool IsCompleted => true;\n" +
                "    public T GetResult() => default;\n" +
                "    public void OnCompleted(Action continuation) {}\n" +
                "    public void UnsafeOnCompleted(Action continuation) {}\n" +
                "  }\n" +
                "  public struct StructAwaitable<T> where T : struct {\n" +
                "    public StructAwaiter<T> GetAwaiter() => default;\n" +
                "  }\n" +
                "  public interface IMarker5144 {}\n" +
                "  public struct IfaceAwaiter<T> : ICriticalNotifyCompletion where T : IMarker5144 {\n" +
                "    public bool IsCompleted => true;\n" +
                "    public T GetResult() => default!;\n" +
                "    public void OnCompleted(Action continuation) {}\n" +
                "    public void UnsafeOnCompleted(Action continuation) {}\n" +
                "  }\n" +
                "  public struct IfaceAwaitable<T> where T : IMarker5144 {\n" +
                "    public IfaceAwaiter<T> GetAwaiter() => default;\n" +
                "  }\n" +
                "}\n",
            assemblyName: "HostConstrainedAwaiter5144"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithRuntimeReferences([]string{fixture.AssemblyPath})
        Assert.True(resolver.IsHostBacked)
        let set = resolver.ImageSet!!
        let constrainedMod = set.FindModule("HostConstrainedAwaiter5144")!!
        let context = CompilationImportContext(set)

        let tree = SyntaxTree.Parse(
            "package P\nstruct LocalStruct { var X int32 }\nclass LocalClass { var Y int32 }\nfunc Main() {}\n"
        )
        let compilation = Compilation(resolver, tree)
        let localStruct = compilation.BoundProgram.Structs.Single((s StructSymbol) -> s.Name == "LocalStruct")
        let localClass = compilation.BoundProgram.Structs.Single((s StructSymbol) -> s.Name == "LocalClass")

        let structAwaitableDef = RequireType(constrainedMod, "N5144Constrained.StructAwaitable`1")
        let structAwaitable = context.GetConstructed(structAwaitableDef, ImmutableArray.Create[TypeSymbol](localStruct))
        let structShape = AwaitableShape.Resolve(structAwaitable, resolver)
        Assert.NotNull(structShape)
        let structAwaiterSym = Assert.IsType[ConstructedMetadataTypeSymbol](structShape!!.SubstitutedAwaiterType)
        Assert.Equal("N5144Constrained.StructAwaiter`1", structAwaiterSym.Definition.FullName)
        Assert.Same(localStruct, structAwaiterSym.TypeArguments[0])

        let ifaceAwaitableDef = RequireType(constrainedMod, "N5144Constrained.IfaceAwaitable`1")
        let ifaceAwaitable = context.GetConstructed(ifaceAwaitableDef, ImmutableArray.Create[TypeSymbol](localClass))
        let ifaceShape = AwaitableShape.Resolve(ifaceAwaitable, resolver)
        Assert.NotNull(ifaceShape)
        let ifaceAwaiterSym = Assert.IsType[ConstructedMetadataTypeSymbol](ifaceShape!!.SubstitutedAwaiterType)
        Assert.Equal("N5144Constrained.IfaceAwaiter`1", ifaceAwaiterSym.Definition.FullName)
        Assert.Same(localClass, ifaceAwaiterSym.TypeArguments[0])

        let body = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundExpressionStatement(
                    nil,
                    BoundAwaitExpression(nil, BoundDefaultExpression(nil, structAwaitable), localStruct)
                ),
                BoundExpressionStatement(
                    nil,
                    BoundAwaitExpression(nil, BoundDefaultExpression(nil, ifaceAwaitable), localClass)
                )
            )
        )
        let kickoff = FunctionSymbol("RunConstrained", ImmutableArray[ParameterSymbol].Empty, TypeSymbol.Void){
            IsAsync = true
        }
        let plan = AsyncStateMachineRewriter.RewriteSingle(kickoff, body, resolver, "P")
        Assert.NotNull(plan)
        let moveNext = MoveNextBodyRewriter.Build(plan)
        Assert.NotNull(moveNext)
        let markers = moveNext.Body.Descendants().OfType[BoundStateMachineAwaitOnCompleted]().ToList()
        Assert.Equal(2, markers.Count)
        Assert.Contains(
            markers,
            (m BoundStateMachineAwaitOnCompleted) -> m.AwaiterTypeSymbol is ConstructedMetadataTypeSymbol c &&
                c.Definition.FullName == "N5144Constrained.StructAwaiter`1" &&
                object.ReferenceEquals(c.TypeArguments[0], localStruct)
        )
        Assert.Contains(
            markers,
            (m BoundStateMachineAwaitOnCompleted) -> m.AwaiterTypeSymbol is ConstructedMetadataTypeSymbol c &&
                c.Definition.FullName == "N5144Constrained.IfaceAwaiter`1" &&
                object.ReferenceEquals(c.TypeArguments[0], localClass)
        )
    }

    @Fact
    func CodeFixes_IndexFullName_And_InterfaceSlotMatching_Handle_HandleBacked_Symbols() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let rangeType = RequireType(coreLib, "System.Range")
        let indexType = RequireType(coreLib, "System.Index")
        let disposableType = RequireType(coreLib, "System.IDisposable")
        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let listOfStr = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))

        Assert.Null(rangeType.ClrType)
        Assert.Null(indexType.ClrType)
        Assert.Null(disposableType.ClrType)
        Assert.Null(listOfStr.ClrType)

        Assert.Equal("System.Range", MetadataTypeSymbolQueries.GetFullNameOrName(rangeType))
        Assert.Equal("System.Index", MetadataTypeSymbolQueries.GetFullNameOrName(indexType))

        let disposeFn = FunctionSymbol("Dispose", ImmutableArray[ParameterSymbol].Empty, TypeSymbol.Void)
        let wrongDisposeFn = FunctionSymbol(
            "Dispose",
            ImmutableArray.Create(ParameterSymbol("disposing", TypeSymbol.Bool)),
            TypeSymbol.Void
        )
        Assert.True(
            MetadataTypeSymbolQueries.MatchesImportedInterfaceSlot(disposableType, isBaseType: false, disposeFn)
        )
        Assert.False(
            MetadataTypeSymbolQueries.MatchesImportedInterfaceSlot(disposableType, isBaseType: false, wrongDisposeFn)
        )

        let containsStrFn = FunctionSymbol(
            "Contains",
            ImmutableArray.Create(ParameterSymbol("item", TypeSymbol.String)),
            TypeSymbol.Bool
        )
        let containsIntFn = FunctionSymbol(
            "Contains",
            ImmutableArray.Create(ParameterSymbol("item", TypeSymbol.Int32)),
            TypeSymbol.Bool
        )
        Assert.True(MetadataTypeSymbolQueries.MatchesImportedInterfaceSlot(listOfStr, isBaseType: true, containsStrFn))
        Assert.False(MetadataTypeSymbolQueries.MatchesImportedInterfaceSlot(listOfStr, isBaseType: true, containsIntFn))
    }

    @Fact
    func SemanticModel_ExpectedType_And_Receivers_Handle_HandleBacked_Symbols() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let metadataTp = listDef.TypeParameters[0]
        let sourceTp = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)

        let tree = SyntaxTree.Parse("package P\nfunc f() int32 -> 1\n")
        let compilation = Compilation(tree)
        let model = compilation.GetSemanticModel(tree)

        let openMetadataList = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](metadataTp))
        let closedMetadataList = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let metadataTpArray = set.GetArray(metadataTp)

        Assert.True(model.ContainsOpenClrGenericParameter(metadataTp))
        Assert.True(model.ContainsOpenClrGenericParameter(openMetadataList))
        Assert.True(model.ContainsOpenClrGenericParameter(metadataTpArray))
        Assert.False(model.ContainsOpenClrGenericParameter(sourceTp))
        Assert.False(model.ContainsOpenClrGenericParameter(closedMetadataList))

        let stringType = RequireType(coreLib, "System.String")
        let parsableDef = RequireType(coreLib, "System.IParsable`1")
        let numberDef = RequireType(coreLib, "System.Numerics.INumber`1")
        let int32Type = RequireType(coreLib, "System.Int32")
        let parsableInt = set.GetConstructed(parsableDef, ImmutableArray.Create[TypeSymbol](int32Type))
        let numberInt = set.GetConstructed(numberDef, ImmutableArray.Create[TypeSymbol](int32Type))

        Assert.True(MetadataTypeSymbolQueries.IsImportedOrBuiltInType(stringType))
        let emptyField = typeof(string).GetField("Empty", BindingFlags.Public | BindingFlags.Static)!!
        Assert.True(MetadataTypeSymbolQueries.MatchesStaticImportedPropertyOrField(stringType, "Empty", emptyField))
        Assert.False(MetadataTypeSymbolQueries.MatchesStaticImportedPropertyOrField(int32Type, "Empty", emptyField))

        let isNullOrEmpty = typeof(string).GetMethod("IsNullOrEmpty", []Type{typeof(string)})!!
        Assert.True(
            MetadataTypeSymbolQueries.MatchesStaticImportedMethod(
                stringType,
                isNullOrEmpty,
                (a MethodInfo, b MethodInfo) -> a.Equals(b)
            )
        )
        Assert.False(
            MetadataTypeSymbolQueries.MatchesStaticImportedMethod(
                int32Type,
                isNullOrEmpty,
                (a MethodInfo, b MethodInfo) -> a.Equals(b)
            )
        )

        let parseMethod = typeof(IParsable[_]).GetMethod("Parse", BindingFlags.Public | BindingFlags.Static)!!
        Assert.True(
            MetadataTypeSymbolQueries.MatchesConstrainedStaticImportedMethod(
                parsableInt,
                numberInt,
                parseMethod,
                (a MethodInfo, b MethodInfo) -> a.Equals(b)
            )
        )
        Assert.False(
            MetadataTypeSymbolQueries.MatchesConstrainedStaticImportedMethod(
                parsableInt,
                stringType,
                parseMethod,
                (a MethodInfo, b MethodInfo) -> a.Equals(b)
            )
        )
    }

    @Fact
    func StructValue_Handles_HandleBacked_MetadataEnum_Field_In_Explicit_Layout() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let dayOfWeek = RequireType(coreLib, "System.DayOfWeek")
        Assert.Null(dayOfWeek.ClrType)
        Assert.True(dayOfWeek.Kinds.IsEnum)

        let enumField = FieldSymbol("Day", dayOfWeek, Accessibility.Public)
        enumField.SetExplicitOffset(0)
        let rawField = FieldSymbol("Raw", TypeSymbol.Int32, Accessibility.Public)
        rawField.SetExplicitOffset(0)
        let structSym = StructSymbol(
            "ExplicitEnumUnion",
            ImmutableArray.Create(enumField, rawField),
            Accessibility.Public,
            nil,
            "Test",
            false,
            false,
            false,
            ImmutableArray[ParameterSymbol].Empty,
            false,
            nil,
            nil
        )
        structSym.SetLayoutMetadata(StructLayoutMetadata(LayoutKind.Explicit, pack: nil, size: nil))

        let instance = StructValue(structSym)
        instance.Fields["Day"] = DayOfWeek.Wednesday
        Assert.Equal(int32(DayOfWeek.Wednesday), instance.Fields["Raw"])
        instance.Fields["Raw"] = 5
        Assert.Equal(5, instance.Fields["Day"])
    }

    @Fact
    func MetadataTypeSymbol_And_ConstructedMetadataTypeSymbol_Expose_Namespace_And_TypeArguments() {
        using let resolver = HandleResolver()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!

        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let listEnumeratorDef = RequireType(coreLib, "System.Collections.Generic.List`1+Enumerator")
        let listInt = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))

        Assert.Equal("System.Collections.Generic", listDef.ContainingNamespace)
        Assert.Equal("System.Collections.Generic", listEnumeratorDef.ContainingNamespace)
        Assert.Same(listDef, listEnumeratorDef.ContainingType)

        Assert.Equal("System.Collections.Generic", listInt.ContainingNamespace)
        Assert.Same(listDef, listInt.ConstructedFrom)
        Assert.Equal(1, listInt.ConstructedTypeArguments.Length)
        Assert.Same(TypeSymbol.Int32, listInt.ConstructedTypeArguments[0])
        Assert.NotNull(listInt.BaseType)
    }

    shared {
        private let ForbiddenPattern Regex = Regex("\\.ClrType\\b", RegexOptions.Compiled)

        private func HandleResolver() ReferenceResolver {
            using let _ = MetadataModel.Override(MetadataModelMode.Handles)
            return ReferenceResolver.Default()
        }

        private func RequireType(module MetadataModule, fullName string) MetadataTypeSymbol {
            Assert.True(module.TryGetDefinition(fullName, out var handle), "Missing type $fullName")
            return module.GetTypeSymbol(handle)
        }

        private func CreateDummyRuntimeAsyncCapabilities() RuntimeAsyncCapabilities {
            let dummy = typeof(object).GetMethod("ToString", Type.EmptyTypes)!!
            return RuntimeAsyncCapabilities(
                typeof(object),
                dummy,
                dummy,
                dummy,
                dummy,
                dummy,
                dummy,
                dummy,
                dummy,
                dummy,
                dummy,
                nil,
                nil
            )
        }

        private func ScanFile(file string, offenders List[string]) {
            let relative = TestSource.RelativeStem(file)
            let lines = File.ReadAllLines(file)
            for var i = 0; i < lines.Length; i++ {
                let code = StripCommentsAndStrings(lines[i])
                if ForbiddenPattern.IsMatch(code) {
                    offenders.Add("$relative:${i + 1}: ${lines[i].Trim()}")
                }
            }
        }

        private func StripCommentsAndStrings(line string) string {
            let sb = StringBuilder(line.Length)
            var i = 0
            while i < line.Length {
                if i + 1 < line.Length && line[i] == '/' && line[i + 1] == '/' {
                    break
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
