// <copyright file="Issue5144LoweringAndConsumerHandleBackedTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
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

        let dummyAwaitOperand = BoundDefaultExpression(nil, taskType)
        let awaitExpr = BoundAwaitExpression(nil, dummyAwaitOperand, TypeSymbol.Void)
        let bodyWithHandleTask = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](BoundExpressionStatement(nil, awaitExpr))
        )
        Assert.True(RuntimeAsyncEligibility.IsPreparedBodyEligible(bodyWithHandleTask))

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
            out var valueType
        )
        Assert.Equal("Key", keyProp.Name)
        Assert.Equal("Value", valueProp.Name)
        Assert.Same(TypeSymbol.String, keyType)
        Assert.Same(TypeSymbol.Int32, valueType)

        let disposeMethod = MetadataTypeSymbolQueries.ResolveSyncEnumeratorDisposeMethod(disposableType)
        Assert.NotNull(disposeMethod)
        Assert.Equal("Dispose", disposeMethod!!.Name)
        Assert.Null(MetadataTypeSymbolQueries.ResolveSyncEnumeratorDisposeMethod(objectType))

        Assert.True(MetadataTypeSymbolQueries.TryGetReflectionType(dateTimeType, resolver, out var resolvedDateTime))
        Assert.Equal("System.DateTime", resolvedDateTime.FullName)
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
