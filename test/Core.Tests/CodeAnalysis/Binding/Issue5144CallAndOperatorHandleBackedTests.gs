// <copyright file="Issue5144CallAndOperatorHandleBackedTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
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
import System.IO
import System.Linq
import System.Reflection
import System.Security.Cryptography
import System.Text
import System.Text.RegularExpressions
import Xunit

/// ADR-0209 PR 6e-v (#5144): source-level `.ClrType` regression guard and handle-backed (`ClrType == nil`)
/// behavioral & PE parity tests for `ExpressionBinder.Calls*`, `OverloadResolution/*`,
/// `ExpressionBinder.Operators`, `ClrOperatorResolution`, `ExpressionBinder.Literals`,
/// `ExpressionBinder.gs`, `LambdaBinder`, `ExpressionBinder.UserIndexers`,
/// `ExpressionBinder.ManagedReferences`, and `CallBindingHandleQueries`.
open class Issue5144CallAndOperatorHandleBackedTests {
    // -------------------------------------------------------------------------
    // 1. Source-level regression guard: 0 `.ClrType` / `ClrType:` code reads
    //    across all 15 migrated files and `CallBindingHandleQueries.gs`
    // -------------------------------------------------------------------------

    @Fact
    func No_ClrType_References_In_Migrated_6ev_Binding_Files() {
        let offenders = List[string]()
        let targets = []string{
            "src/Core/CodeAnalysis/Binding/ExpressionBinder.Calls.Invocation",
            "src/Core/CodeAnalysis/Binding/OverloadResolution/ClrOverloadResolution",
            "src/Core/CodeAnalysis/Binding/ExpressionBinder.Calls.Arguments",
            "src/Core/CodeAnalysis/Binding/ExpressionBinder",
            "src/Core/CodeAnalysis/Binding/ExpressionBinder.Operators",
            "src/Core/CodeAnalysis/Binding/ExpressionBinder.Calls",
            "src/Core/CodeAnalysis/Binding/ClrOperatorResolution",
            "src/Core/CodeAnalysis/Binding/ExpressionBinder.Literals",
            "src/Core/CodeAnalysis/Binding/OverloadResolution/OverloadResolver.Candidates",
            "src/Core/CodeAnalysis/Binding/LambdaBinder",
            "src/Core/CodeAnalysis/Binding/OverloadResolution/OverloadResolver.Constructors",
            "src/Core/CodeAnalysis/Binding/OverloadResolution/OverloadResolver.CallBinding",
            "src/Core/CodeAnalysis/Binding/OverloadResolution/OverloadResolver.Invocations",
            "src/Core/CodeAnalysis/Binding/ExpressionBinder.UserIndexers",
            "src/Core/CodeAnalysis/Binding/ExpressionBinder.ManagedReferences",
            "src/Core/CodeAnalysis/Binding/CallBindingHandleQueries"
        }
        Assert.Equal(16, targets.Length)
        for rel in targets {
            let fullPath = TestSource.SourcePath(rel)
            Assert.True(File.Exists(fullPath), "Expected source file not found: $fullPath")
            ScanFileForClrType(fullPath, offenders)
        }
        if offenders.Count > 0 {
            let sb = StringBuilder()
            sb.AppendLine(
                "ADR-0209 PR 6e-v regression: found ${offenders.Count} `ClrType` code reference(s) in migrated binding files:"
            )
            for offender in offenders {
                sb.AppendLine("  $offender")
            }
            Assert.Fail(sb.ToString())
        }
    }

    // -------------------------------------------------------------------------
    // 2. Handle-backed operator resolution (`ClrOperatorResolution`), lifted
    //    nullable operators, inherited base operators, and conversion operators
    //    on reference-only third-party DLL types (`ClrType == nil`)
    // -------------------------------------------------------------------------

    @Fact
    func ClrOperatorResolution_HandleBacked_Binary_Unary_Inherited_Lifted_And_Conversion_OnReferenceOnlyDll() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace Ops5144 {\n" +
                "    public class BaseAmount {\n" +
                "        public int Value { get; }\n" +
                "        public BaseAmount(int value) { Value = value; }\n" +
                "        public static BaseAmount operator +(BaseAmount a, BaseAmount b) => new BaseAmount(a.Value + b.Value);\n" +
                "        public static BaseAmount operator -(BaseAmount a) => new BaseAmount(-a.Value);\n" +
                "    }\n" +
                "    public sealed class DerivedAmount : BaseAmount {\n" +
                "        public DerivedAmount(int value) : base(value) {}\n" +
                "    }\n" +
                "    public readonly struct Vec2 {\n" +
                "        public int X { get; }\n" +
                "        public int Y { get; }\n" +
                "        public Vec2(int x, int y) { X = x; Y = y; }\n" +
                "        public static Vec2 operator +(Vec2 a, Vec2 b) => new Vec2(a.X + b.X, a.Y + b.Y);\n" +
                "        public static bool operator ==(Vec2 a, Vec2 b) => a.X == b.X && a.Y == b.Y;\n" +
                "        public static bool operator !=(Vec2 a, Vec2 b) => !(a == b);\n" +
                "        public static Vec2 operator -(Vec2 a) => new Vec2(-a.X, -a.Y);\n" +
                "        public static implicit operator int(Vec2 v) => v.X + v.Y;\n" +
                "        public override bool Equals(object? obj) => obj is Vec2 other && this == other;\n" +
                "        public override int GetHashCode() => X ^ Y;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "Ops5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("Ops5144Lib")!!
        let baseAmount = RequireType(mod_, "Ops5144.BaseAmount")
        let derivedAmount = RequireType(mod_, "Ops5144.DerivedAmount")
        let vec2 = RequireType(mod_, "Ops5144.Vec2")
        let nullableVec2 = NullableTypeSymbol.Get(vec2)

        Assert.Null(baseAmount.ClrType)
        Assert.Null(derivedAmount.ClrType)
        Assert.Null(vec2.ClrType)
        Assert.Null(nullableVec2.ClrType)

        // Direct binary + and == on handle-backed struct
        Assert.True(
            ClrOperatorResolution.TryResolveBinary(
                SyntaxKind.PlusToken,
                vec2,
                vec2,
                out var vecPlus,
                out var vecPlusAmb,
                resolver
            )
        )
        Assert.False(vecPlusAmb)
        Assert.Equal("op_Addition", vecPlus.Name)

        Assert.True(
            ClrOperatorResolution.TryResolveBinary(
                SyntaxKind.EqualsEqualsToken,
                vec2,
                vec2,
                out var vecEq,
                out _,
                resolver
            )
        )
        Assert.Equal("op_Equality", vecEq.Name)

        // Lifted nullable value-type operands unwrap to Vec2 for operator discovery (#2388)
        Assert.True(
            ClrOperatorResolution.TryResolveBinary(
                SyntaxKind.EqualsEqualsToken,
                nullableVec2,
                nullableVec2,
                out var liftedEq,
                out _,
                resolver
            )
        )
        Assert.Equal("op_Equality", liftedEq.Name)

        // Inherited binary and unary operators on DerivedAmount : BaseAmount
        Assert.True(
            ClrOperatorResolution.TryResolveBinary(
                SyntaxKind.PlusToken,
                derivedAmount,
                derivedAmount,
                out var inheritedPlus,
                out _,
                resolver
            )
        )
        Assert.Equal("op_Addition", inheritedPlus.Name)

        Assert.True(
            ClrOperatorResolution.TryResolveUnary(
                SyntaxKind.MinusToken,
                derivedAmount,
                out var inheritedNeg,
                out _,
                resolver
            )
        )
        Assert.Equal("op_UnaryNegation", inheritedNeg.Name)

        // Implicit conversion operator Vec2 -> int32 and lifted Vec2? -> int32?
        Assert.True(
            ClrOperatorResolution.TryResolveConversionForTypes(
                vec2,
                TypeSymbol.Int32,
                allowExplicit: false,
                out var convOp,
                out var isExp,
                resolver
            )
        )
        Assert.False(isExp)
        Assert.Equal("op_Implicit", convOp.Name)

        Assert.True(
            ClrOperatorResolution.TryResolveConversionForTypes(
                nullableVec2,
                NullableTypeSymbol.Get(TypeSymbol.Int32),
                allowExplicit: false,
                out var liftedConvOp,
                out var liftedExp,
                resolver
            )
        )
        Assert.False(liftedExp)
        Assert.Equal("op_Implicit", liftedConvOp.Name)
    }

    // -------------------------------------------------------------------------
    // 3. Handle-backed generic constraints, delegate variance/identity,
    //    awaitables, collections, exception assignability, lexical owner,
    //    MVID isolation, and unsigned BCL spoof rejection
    // -------------------------------------------------------------------------

    @Fact
    func HandleBacked_Constraints_Delegates_Awaitables_Collections_MvidIsolation_And_SpoofRejection() {
        using let libA = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "using System.Collections;\n" +
                "using System.Collections.Generic;\n" +
                "using System.Runtime.CompilerServices;\n" +
                "namespace Mvid5144 {\n" +
                "    public interface ITag {}\n" +
                "    public class Widget : ITag {}\n" +
                "    public delegate TOut Transform<in TIn, out TOut>(TIn input);\n" +
                "    public class CustomException : Exception {}\n" +
                "    public class CustomAwaiter : INotifyCompletion {\n" +
                "        public bool IsCompleted => true;\n" +
                "        public void OnCompleted(Action continuation) {}\n" +
                "        public string? GetResult() => null;\n" +
                "    }\n" +
                "    public class CustomAwaitable {\n" +
                "        public CustomAwaiter GetAwaiter() => new();\n" +
                "    }\n" +
                "    public class GenericAwaiter<T> : INotifyCompletion {\n" +
                "        public bool IsCompleted => true;\n" +
                "        public void OnCompleted(Action continuation) {}\n" +
                "        public T GetResult() => default!;\n" +
                "    }\n" +
                "    public class GenericAwaitable<T> {\n" +
                "        public GenericAwaiter<T> GetAwaiter() => new();\n" +
                "    }\n" +
                "    public class ExplicitAddMap : ICollection<KeyValuePair<string, int>> {\n" +
                "        public int Count => 0;\n" +
                "        public bool IsReadOnly => false;\n" +
                "        void ICollection<KeyValuePair<string, int>>.Add(KeyValuePair<string, int> item) {}\n" +
                "        public void Clear() {}\n" +
                "        public bool Contains(KeyValuePair<string, int> item) => false;\n" +
                "        public void CopyTo(KeyValuePair<string, int>[] array, int arrayIndex) {}\n" +
                "        public bool Remove(KeyValuePair<string, int> item) => false;\n" +
                "        public IEnumerator<KeyValuePair<string, int>> GetEnumerator() => throw new NotImplementedException();\n" +
                "        IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();\n" +
                "    }\n" +
                "    public class OuterProtected {\n" +
                "        protected class InnerSecret {}\n" +
                "        public class InnerPublic {}\n" +
                "    }\n" +
                "    public static class GenericConstrained {\n" +
                "        public static void NeedsTag<T>(T x) where T : ITag {}\n" +
                "        public static void NeedsListOfNonNullString<T>(T x) where T : IList<string> {}\n" +
                "        public static void NeedsDependent<T, U>(T a, U b) where U : IEnumerable<T> {}\n" +
                "    }\n" +
                "}\n",
            assemblyName: "Mvid5144A"
        )
        using let libB = CSharpFixture(
            "#nullable enable\n" +
                "namespace Mvid5144 {\n" +
                "    public interface ITag {}\n" +
                "    public class Widget : ITag {}\n" +
                "    public delegate TOut Transform<in TIn, out TOut>(TIn input);\n" +
                "}\n" +
                "namespace System {\n" +
                "    public delegate TResult Func<out TResult>();\n" +
                "    public class FormattableString {}\n" +
                "}\n" +
                "namespace System.Threading.Tasks {\n" +
                "    public class Task {}\n" +
                "}\n",
            assemblyName: "Mvid5144B"
        )

        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{libA.AssemblyPath, libB.AssemblyPath})
        let set = resolver.ImageSet!!
        let modA = set.FindModule("Mvid5144A")!!
        let modB = set.FindModule("Mvid5144B")!!

        let widgetA = RequireType(modA, "Mvid5144.Widget")
        let widgetB = RequireType(modB, "Mvid5144.Widget")
        let transformADef = RequireType(modA, "Mvid5144.Transform`2")
        let transformBDef = RequireType(modB, "Mvid5144.Transform`2")
        let customEx = RequireType(modA, "Mvid5144.CustomException")
        let customAwaitable = RequireType(modA, "Mvid5144.CustomAwaitable")
        let genericAwaitableDef = RequireType(modA, "Mvid5144.GenericAwaitable`1")
        let explicitAddMap = RequireType(modA, "Mvid5144.ExplicitAddMap")
        let innerSecret = RequireType(modA, "Mvid5144.OuterProtected+InnerSecret")
        let innerPublic = RequireType(modA, "Mvid5144.OuterProtected+InnerPublic")
        let fakeFunc = RequireType(modB, "System.Func`1")
        let fakeFormattable = RequireType(modB, "System.FormattableString")
        let fakeTask = RequireType(modB, "System.Threading.Tasks.Task")
        let realException = RequireCoreLibType(set, "System.Exception")
        let realTask = RequireCoreLibType(set, "System.Threading.Tasks.Task")
        let realFuncDef = RequireCoreLibType(set, "System.Func`1")
        let listDef = RequireCoreLibType(set, "System.Collections.Generic.List`1")

        // All handle-backed symbols have ClrType == nil
        Assert.Null(widgetA.ClrType)
        Assert.Null(widgetB.ClrType)
        Assert.Null(customAwaitable.ClrType)
        Assert.Null(explicitAddMap.ClrType)
        Assert.Null(fakeFunc.ClrType)

        // Concrete backing distinguishes handle-backed metadata types from erased source types
        Assert.True(CallBindingHandleQueries.HasConcreteClrBacking(widgetA))
        Assert.False(CallBindingHandleQueries.IsErasedWithoutImportedClrBacking(widgetA))
        let unconstrainedTp = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        Assert.False(CallBindingHandleQueries.HasConcreteClrBacking(unconstrainedTp))
        Assert.True(CallBindingHandleQueries.IsErasedWithoutImportedClrBacking(unconstrainedTp))

        // MVID isolation: WidgetA satisfies ITag from A, WidgetB does NOT satisfy ITag from A
        let iTagARefl = ResolveReflFromAssembly(resolver, "Mvid5144A", "Mvid5144.ITag")
        Assert.True(CallBindingHandleQueries.ImportedSymbolSatisfiesReflectionConstraint(widgetA, iTagARefl))
        Assert.False(CallBindingHandleQueries.ImportedSymbolSatisfiesReflectionConstraint(widgetB, iTagARefl))

        // Delegate variance & cross-MVID identity isolation
        let ctx = CompilationImportContext(set)
        let transObjToStrA = ctx.GetConstructed(
            transformADef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Object, TypeSymbol.String)
        )
        let transStrToObjA = ctx.GetConstructed(
            transformADef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Object)
        )
        let transObjToStrB = ctx.GetConstructed(
            transformBDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Object, TypeSymbol.String)
        )
        let varianceFn = (s TypeSymbol, t TypeSymbol) -> Conversion.IsVarianceArgumentCompatible(
            s.StripToBareShape(),
            t.StripToBareShape(),
            allowPlatformNilCheck: true
        )
        Assert.True(
            CallBindingHandleQueries.AreSameOpenDelegateVarianceCompatible(transObjToStrA, transStrToObjA, varianceFn)
        )
        Assert.False(
            CallBindingHandleQueries.AreSameOpenDelegateVarianceCompatible(transStrToObjA, transObjToStrA, varianceFn)
        )
        Assert.False(
            CallBindingHandleQueries.AreSameOpenDelegateVarianceCompatible(transObjToStrA, transObjToStrB, varianceFn)
        )
        Assert.True(CallBindingHandleQueries.SameDelegateIdentity(transObjToStrA, transObjToStrA, (t TypeSymbol) -> t))
        Assert.False(CallBindingHandleQueries.SameDelegateIdentity(transObjToStrA, transObjToStrB, (t TypeSymbol) -> t))

        // Unsigned third-party BCL spoofs are rejected
        let realFuncInt = ctx.GetConstructed(realFuncDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let fakeFuncInt = ctx.GetConstructed(fakeFunc, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        Assert.True(CallBindingHandleQueries.IsCanonicalFunctionDelegate(realFuncInt))
        Assert.False(CallBindingHandleQueries.IsCanonicalFunctionDelegate(fakeFuncInt))
        Assert.False(CallBindingHandleQueries.IsFuncOrActionDelegateSymbol(fakeFuncInt))
        Assert.False(CallBindingHandleQueries.IsFormattableStringTargetType(fakeFormattable))
        Assert.True(CallBindingHandleQueries.IsNonGenericTaskReturnType(realTask))
        Assert.False(CallBindingHandleQueries.IsNonGenericTaskReturnType(fakeTask))

        // Handle-backed awaitables preserve nullable result type (`string?`)
        Assert.True(CallBindingHandleQueries.TryGetAwaitableResultType(customAwaitable, out var awaitedStr))
        Assert.True(awaitedStr.IsStatedNullable)
        let nullableStr = NullableTypeSymbol.Get(TypeSymbol.String)
        let genericAwaitNullStr = ctx.GetConstructed(
            genericAwaitableDef,
            ImmutableArray.Create[TypeSymbol](nullableStr)
        )
        Assert.True(CallBindingHandleQueries.TryGetAwaitableResultType(genericAwaitNullStr, out var awaitedGeneric))
        Assert.True(awaitedGeneric.IsStatedNullable)

        // Handle-backed collection Add & element-type discovery (including explicit ICollection<KVP>.Add)
        Assert.True(CallBindingHandleQueries.HasMetadataCollectionAdd(explicitAddMap, unaryOnly: false))
        Assert.True(CallBindingHandleQueries.HasMetadataCollectionAdd(explicitAddMap, unaryOnly: true))
        Assert.True(CallBindingHandleQueries.TryGetMetadataCollectionElementType(explicitAddMap, out var mapElem))
        Assert.True(MetadataTypeSymbolQueries.HasFullName(mapElem, "System.Collections.Generic.KeyValuePair`2"))

        // Exception assignability on handle-backed metadata types
        Assert.True(StatementBinderHandleQueries.IsAssignableToExceptionType(customEx, realException, resolver))
        Assert.False(StatementBinderHandleQueries.IsAssignableToExceptionType(widgetA, realException, resolver))

        // Lexical-owner visibility check & deterministic canonical key on handle-backed metadata types
        Assert.True(CallBindingHandleQueries.MetadataTypeRequiresLexicalOwner(innerSecret, (_ TypeSymbol?) -> false))
        Assert.False(CallBindingHandleQueries.MetadataTypeRequiresLexicalOwner(innerPublic, (_ TypeSymbol?) -> false))
        Assert.True(
            CallBindingHandleQueries.TryFormatMetadataCanonicalKey(
                transObjToStrA,
                (t TypeSymbol) -> t.Name,
                out var keyA
            )
        )
        Assert.True(
            CallBindingHandleQueries.TryFormatMetadataCanonicalKey(
                transObjToStrB,
                (t TypeSymbol) -> t.Name,
                out var keyB
            )
        )
        Assert.NotEqual(keyA, keyB)

        // Symbolic generic constraint check over handle-backed List[string?] vs `where T : IList<string>`
        let listStr = ctx.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let listNullStr = ctx.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](nullableStr))
        let constrainedClassRefl = ResolveReflFromAssembly(resolver, "Mvid5144A", "Mvid5144.GenericConstrained")
        let needsListMethod = constrainedClassRefl.GetMethod("NeedsListOfNonNullString")!!
        let tParam = needsListMethod.GetGenericArguments()[0]
        let rawConstraint = tParam.GetGenericParameterConstraints()[0]
        let reflListStr = ResolveRefl(resolver, "System.Collections.Generic.List`1").MakeGenericType(
            ResolveRefl(resolver, "System.String")
        )
        Assert.True(
            ClrOverloadResolution.TryEvaluateGenericConstraintSymbolically(
                tParam,
                0,
                rawConstraint,
                []Type{tParam},
                []Type{reflListStr},
                ImmutableArray.Create[TypeSymbol?](listStr),
                listStr,
                out var satNonNull
            )
        )
        Assert.True(satNonNull)
        Assert.True(
            ClrOverloadResolution.TryEvaluateGenericConstraintSymbolically(
                tParam,
                0,
                rawConstraint,
                []Type{tParam},
                []Type{reflListStr},
                ImmutableArray.Create[TypeSymbol?](listNullStr),
                listNullStr,
                out var satNullable
            )
        )
        Assert.False(satNullable)

        // Numeric widening ranking without reflection
        Assert.Equal(
            -1,
            CallBindingHandleQueries.CompareNumericConversionTargetsForSymbols(
                TypeSymbol.Int32,
                TypeSymbol.Int64,
                TypeSymbol.Int16
            )
        )
        Assert.Equal(
            1,
            CallBindingHandleQueries.CompareNumericTargetsForSymbols(
                TypeSymbol.Float64,
                TypeSymbol.Int64,
                TypeSymbol.Int32
            )
        )
    }

    // -------------------------------------------------------------------------
    // 4. End-to-end `mlc` vs `handles` vs `compare` byte-identical PE parity
    //    (with ADR-0154 discrimination witness) across overload resolution,
    //    generic inference/constraints, operators, literals, lambdas,
    //    constructors, collection initializers, delegates, and multi-indexers
    // -------------------------------------------------------------------------

    @Fact
    func EndToEnd_Handles_And_Mlc_ByteIdentical_Pe_Parity_With_Adr0154_Witness() {
        using let libFixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "using System.Collections.Generic;\n" +
                "using System.Threading.Tasks;\n" +
                "namespace CallOpParity5144 {\n" +
                "    public interface IScore { int Score { get; } }\n" +
                "    public class BaseScore : IScore {\n" +
                "        public int Score { get; }\n" +
                "        public BaseScore(int score) { Score = score; }\n" +
                "        public static BaseScore operator +(BaseScore a, BaseScore b) => new BaseScore(a.Score + b.Score);\n" +
                "        public static BaseScore operator -(BaseScore a) => new BaseScore(-a.Score);\n" +
                "    }\n" +
                "    public sealed class PlayerScore : BaseScore {\n" +
                "        public PlayerScore() : base(0) {}\n" +
                "        public PlayerScore(int score) : base(score) {}\n" +
                "    }\n" +
                "    public readonly struct Point2D {\n" +
                "        public int X { get; }\n" +
                "        public int Y { get; }\n" +
                "        public Point2D(int x, int y) { X = x; Y = y; }\n" +
                "        public static Point2D operator +(Point2D a, Point2D b) => new Point2D(a.X + b.X, a.Y + b.Y);\n" +
                "        public static bool operator ==(Point2D a, Point2D b) => a.X == b.X && a.Y == b.Y;\n" +
                "        public static bool operator !=(Point2D a, Point2D b) => !(a == b);\n" +
                "        public static Point2D operator -(Point2D a) => new Point2D(-a.X, -a.Y);\n" +
                "        public override bool Equals(object? obj) => obj is Point2D p && this == p;\n" +
                "        public override int GetHashCode() => X ^ Y;\n" +
                "    }\n" +
                "    public delegate int IntOp(int x);\n" +
                "    public class Grid2D {\n" +
                "        private readonly int[,] _cells = new int[4, 4];\n" +
                "        public int this[int r, int c] {\n" +
                "            get => _cells[r, c];\n" +
                "            set => _cells[r, c] = value;\n" +
                "        }\n" +
                "    }\n" +
                "    public class DomainError : Exception {\n" +
                "        public DomainError(string msg) : base(msg) {}\n" +
                "    }\n" +
                "    public static class Toolkit {\n" +
                "        public static T Pick<T>(T first, T second, Func<T, T, bool> preferFirst) where T : class => preferFirst(first, second) ? first : second;\n" +
                "        public static T CreateDefault<T>() where T : class, new() => new T();\n" +
                "        public static int SumAll(int seed = 0, params int[] values) {\n" +
                "            int s = seed;\n" +
                "            foreach (var v in values) s += v;\n" +
                "            return s;\n" +
                "        }\n" +
                "        public static void Increment(ref int value, in int delta, out int previous) {\n" +
                "            previous = value;\n" +
                "            value += delta;\n" +
                "        }\n" +
                "        public static int Apply(IntOp op, int x) => op(x);\n" +
                "        public static int FormatLen(FormattableString fs) => fs.Format.Length;\n" +
                "        public static int CountFrom<T, U>(U items) where U : IEnumerable<T> {\n" +
                "            int n = 0;\n" +
                "            foreach (var _ in items) n++;\n" +
                "            return n;\n" +
                "        }\n" +
                "    }\n" +
                "}\n",
            assemblyName: "CallOpParity5144Lib"
        )

        let BuildSource = (seedConst int32) -> "package CallOpParityConsumer5144\n" +
            "import System\n" +
            "import System.Collections.Generic\n" +
            "import System.Linq\n" +
            "import System.Threading.Tasks\n" +
            "import CallOpParity5144\n" +
            "public class LocalDomainError : DomainError {\n" +
            "    public init() : base(\"bad\") {}\n" +
            "}\n" +
            "public async func ComputeAsync(n int32) Task[int32] {\n" +
            "    let inner = async (v int32) -> await Task.FromResult(v + 1)\n" +
            "    return await inner(n)\n" +
            "}\n" +
            "public func ExerciseAll(flag bool) int32 {\n" +
            "    let p1 = Point2D(2, 3)\n" +
            "    let p2 = Point2D(4, 5)\n" +
            "    let pSum = p1 + p2\n" +
            "    let pNeg = -p1\n" +
            "    let pEq = if p1 == p2 { 1 } else { 0 }\n" +
            "    let np1 Point2D? = p1\n" +
            "    let np2 Point2D? = p2\n" +
            "    let npEq = if np1 == np2 { 1 } else { 0 }\n" +
            "    let s1 = PlayerScore(10)\n" +
            "    let s2 = PlayerScore(20)\n" +
            "    let sSum = s1 + s2\n" +
            "    let sNeg = -s1\n" +
            "    let picked = Toolkit.Pick(s1, s2, (a, b) -> a.Score >= b.Score)\n" +
            "    let fresh = Toolkit.CreateDefault[PlayerScore]()\n" +
            "    let total = Toolkit.SumAll(seed: $seedConst, 1, 2, 3)\n" +
            "    var counter = 5\n" +
            "    let step = 3\n" +
            "    Toolkit.Increment(ref counter, in step, out var prev)\n" +
            "    let op IntOp = (x int32) -> x * 2\n" +
            "    let directOp = op(4)\n" +
            "    let maybeOp IntOp? = op\n" +
            "    let condOp = maybeOp?(6) ?? 0\n" +
            "    let appliedOp = Toolkit.Apply((x) -> x + 1, 7)\n" +
            "    let fmtLen = Toolkit.FormatLen(\"v=" +
            "$" +
            "{total}\")\n" +
            "    let items = List[int32](){ 1, 2, 3 }\n" +
            "    let depCount = Toolkit.CountFrom[int32, List[int32]](items)\n" +
            "    let grid = Grid2D()\n" +
            "    grid[1, 2] = 9\n" +
            "    let cell = grid[1, 2]\n" +
            "    let defPt = default(Point2D)\n" +
            "    let nameLen = nameof(PlayerScore).Length\n" +
            "    let typeLen = typeof(PlayerScore).Name.Length\n" +
            "    if flag {\n" +
            "        let _ = if flag { 0 } else { throw LocalDomainError() }\n" +
            "    }\n" +
            "    return pSum.X + pNeg.Y + pEq + npEq + sSum.Score + sNeg.Score + picked.Score + fresh.Score + total + counter + prev + directOp + condOp + appliedOp + fmtLen + depCount + cell + defPt.X + nameLen + typeLen\n" +
            "}\n"

        let source = BuildSource(10)
        let mutantSource = BuildSource(11)

        var mlcBytes = Array.Empty[uint8]()
        var handlesBytes = Array.Empty[uint8]()
        var compareBytes = Array.Empty[uint8]()
        var witnessBytes = Array.Empty[uint8]()

        {
            using let mlcMode = MetadataModel.Override(MetadataModelMode.Mlc)
            using let mlcResolver = ReferenceResolver.WithReferences([]string{libFixture.AssemblyPath})
            mlcBytes = EmitDeterministicBytes(source, mlcResolver, assemblyName: "CallOpParityConsumer5144")
        }
        {
            using let handlesMode = MetadataModel.Override(MetadataModelMode.Handles)
            using let handlesResolver = ReferenceResolver.WithReferences([]string{libFixture.AssemblyPath})
            Assert.NotNull(handlesResolver.ImageSet)
            handlesBytes = EmitDeterministicBytes(source, handlesResolver, assemblyName: "CallOpParityConsumer5144")
            witnessBytes = EmitDeterministicBytes(
                mutantSource,
                handlesResolver,
                assemblyName: "CallOpParityConsumer5144"
            )
        }
        {
            using let compareMode = MetadataModel.Override(MetadataModelMode.Compare)
            using let measurements = CompilationMeasurements.Start("parity-6ev")
            using let compareResolver = ReferenceResolver.WithReferences([]string{libFixture.AssemblyPath})
            Assert.NotNull(compareResolver.ImageSet)
            compareBytes = EmitDeterministicBytes(source, compareResolver, assemblyName: "CallOpParityConsumer5144")
            Assert.Equal(0, measurements.GetCounter(MetadataModelComparison.CounterName))
        }

        Assert.NotEmpty(mlcBytes)
        Assert.Equal(mlcBytes, handlesBytes)
        Assert.Equal(SHA256.HashData(mlcBytes), SHA256.HashData(handlesBytes))
        Assert.Equal(SHA256.HashData(mlcBytes), SHA256.HashData(compareBytes))

        // ADR-0154 discrimination witness: changing a single constant alters the emitted PE bytes and SHA-256.
        Assert.NotEqual(handlesBytes, witnessBytes)
        Assert.NotEqual(SHA256.HashData(handlesBytes), SHA256.HashData(witnessBytes))
    }

    // -------------------------------------------------------------------------
    // 5. Round-1 Copilot review regression tests (Findings 1–6)
    // -------------------------------------------------------------------------

    @Fact
    func Round1_Finding1_NumericConversionTarget_Int32PrefersNullableInt32OverNullableInt64AndObject() {
        // Direct comparer assertions matching ClrOverloadResolution.CompareNumericConversionTargets.
        let nullableInt32 = NullableTypeSymbol.Get(TypeSymbol.Int32)
        let nullableInt64 = NullableTypeSymbol.Get(TypeSymbol.Int64)
        Assert.Equal(
            -1,
            CallBindingHandleQueries.CompareNumericConversionTargetsForSymbols(
                nullableInt32,
                nullableInt64,
                TypeSymbol.Int32
            )
        )
        Assert.Equal(
            1,
            CallBindingHandleQueries.CompareNumericConversionTargetsForSymbols(
                nullableInt64,
                nullableInt32,
                TypeSymbol.Int32
            )
        )
        Assert.Equal(
            -1,
            CallBindingHandleQueries.CompareNumericConversionTargetsForSymbols(
                nullableInt32,
                TypeSymbol.Object,
                TypeSymbol.Int32
            )
        )
        Assert.Equal(
            1,
            CallBindingHandleQueries.CompareNumericConversionTargetsForSymbols(
                TypeSymbol.Object,
                nullableInt32,
                TypeSymbol.Int32
            )
        )
        // Actual non-nullable identity must stay 0 so Identity wins via conversion kind.
        Assert.Equal(
            0,
            CallBindingHandleQueries.CompareNumericConversionTargetsForSymbols(
                TypeSymbol.Int32,
                nullableInt32,
                TypeSymbol.Int32
            )
        )

        // End-to-end user overload selection in both mlc and handles modes.
        let source = "package NumericNullableOverload5144\n" +
            "public func PickNullable(x int32?) int32 -> 1\n" +
            "public func PickNullable(x int64?) int32 -> 2\n" +
            "public func PickBoxed(x int32?) int32 -> 10\n" +
            "public func PickBoxed(x object) int32 -> 20\n" +
            "public func UseBoth() int32 -> PickNullable(42) + PickBoxed(42)\n"

        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let modeOverride = MetadataModel.Override(mode)
            using let resolver = SampleReferences.CreateResolver()
            let bound = BindProgram(source, resolver, assemblyName: "NumericNullableOverload5144")
            let errors = bound.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error).ToArray()
            Assert.Empty(errors)

            let useBothEntry = bound.OrderedFunctions.Single(
                (kv KeyValuePair[FunctionSymbol, BoundBlockStatement]) -> kv.Key.Name == "UseBoth"
            )
            let calls = List[BoundCallExpression]()
            CollectBoundCalls(useBothEntry.Value, calls)
            let nullableCall = calls.Single((c BoundCallExpression) -> c.Function.Name == "PickNullable")
            let boxedCall = calls.Single((c BoundCallExpression) -> c.Function.Name == "PickBoxed")
            Assert.True(
                nullableCall.Function.Parameters[0].Type.TryGetValueNullableUnderlying(out var nullableSelected) &&
                    nullableSelected == TypeSymbol.Int32
            )
            Assert.True(
                boxedCall.Function.Parameters[0].Type.TryGetValueNullableUnderlying(out var boxedSelected) &&
                    boxedSelected == TypeSymbol.Int32
            )
        }
    }

    @Fact
    func Round1_Finding2_ImportedSymbolSatisfiesReflectionConstraint_EnforcesGenericArgumentsAndVariance() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!
        let ctx = CompilationImportContext(set)

        let listDef = RequireWellKnown(set, "System.Collections.Generic.List`1")
        let iListDef = RequireWellKnown(set, "System.Collections.Generic.IList`1")
        let iComparerDef = RequireWellKnown(set, "System.Collections.Generic.IComparer`1")

        let iListInt = ctx.GetConstructed(iListDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let listInt = ctx.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let listString = ctx.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
        let iCompObj = ctx.GetConstructed(iComparerDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Object))
        let iCompStr = ctx.GetConstructed(iComparerDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))

        Assert.Null(iListInt.ClrType)
        Assert.Null(listString.ClrType)

        let reflInt = ResolveRefl(resolver, "System.Int32")
        let reflStr = ResolveRefl(resolver, "System.String")
        let reflObj = ResolveRefl(resolver, "System.Object")
        let reflIListStr = ResolveRefl(resolver, "System.Collections.Generic.IList`1").MakeGenericType(reflStr)
        let reflIListInt = ResolveRefl(resolver, "System.Collections.Generic.IList`1").MakeGenericType(reflInt)
        let reflIEnumObj = ResolveRefl(resolver, "System.Collections.Generic.IEnumerable`1").MakeGenericType(reflObj)
        let reflIEnumInt = ResolveRefl(resolver, "System.Collections.Generic.IEnumerable`1").MakeGenericType(reflInt)
        let reflICompStr = ResolveRefl(resolver, "System.Collections.Generic.IComparer`1").MakeGenericType(reflStr)
        let reflICompObj = ResolveRefl(resolver, "System.Collections.Generic.IComparer`1").MakeGenericType(reflObj)

        // Invariant IList<T>: IList[int32] / List[int32] MUST NOT satisfy IList<string>.
        Assert.False(CallBindingHandleQueries.ImportedSymbolSatisfiesReflectionConstraint(iListInt, reflIListStr))
        Assert.False(CallBindingHandleQueries.ImportedSymbolSatisfiesReflectionConstraint(listInt, reflIListStr))
        Assert.True(CallBindingHandleQueries.ImportedSymbolSatisfiesReflectionConstraint(iListInt, reflIListInt))
        Assert.True(CallBindingHandleQueries.ImportedSymbolSatisfiesReflectionConstraint(listInt, reflIListInt))
        Assert.True(CallBindingHandleQueries.ImportedSymbolSatisfiesReflectionConstraint(listString, reflIListStr))

        // Covariant IEnumerable<out T>
        Assert.True(CallBindingHandleQueries.ImportedSymbolSatisfiesReflectionConstraint(listString, reflIEnumObj))
        Assert.False(CallBindingHandleQueries.ImportedSymbolSatisfiesReflectionConstraint(listString, reflIEnumInt))

        // Contravariant IComparer<in T>
        Assert.True(CallBindingHandleQueries.ImportedSymbolSatisfiesReflectionConstraint(iCompObj, reflICompStr))
        Assert.False(CallBindingHandleQueries.ImportedSymbolSatisfiesReflectionConstraint(iCompStr, reflICompObj))
    }

    @Fact
    func Round1_Finding3_AwaiterWithoutINotifyCompletion_ReportsNotAwaitableInsteadOfThrowingInLowering() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace BadAwait5144 {\n" +
                "    public class NotNotifyAwaiter {\n" +
                "        public bool IsCompleted => true;\n" +
                "        public int GetResult() => 7;\n" +
                "    }\n" +
                "    public class BadAwaitable {\n" +
                "        public NotNotifyAwaiter GetAwaiter() => new();\n" +
                "    }\n" +
                "}\n",
            assemblyName: "BadAwait5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("BadAwait5144Lib")!!
        let badAwaitable = RequireType(mod_, "BadAwait5144.BadAwaitable")
        Assert.Null(badAwaitable.ClrType)

        // Metadata awaitable query must reject an awaiter lacking INotifyCompletion.
        Assert.False(CallBindingHandleQueries.TryGetAwaitableResultType(badAwaitable, out _))

        // End-to-end compilation must report a diagnostic cleanly and never throw in lowering.
        let source = "package BadAwaitConsumer5144\n" +
            "import System.Threading.Tasks\n" +
            "import BadAwait5144\n" +
            "public async func Run(x BadAwaitable) Task[int32] {\n" +
            "    return await x\n" +
            "}\n"
        let tree = SyntaxTree.Parse(SourceText.From(source, "BadAwaitConsumer5144.gs"))
        using let compilation = Compilation(resolver, ownsReferences: false, tree){
            IsLibrary = true,
            AssemblyName = "BadAwaitConsumer5144"
        }
        using let stream = MemoryStream()
        let result = compilation.Emit(
            peStream: stream,
            pdbStream: nil,
            refStream: nil,
            assemblyName: "BadAwaitConsumer5144",
            assemblyVersion: "1.0.0.0"
        )
        Assert.False(result.Success)
        Assert.Contains(result.Diagnostics, (d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
    }

    @Fact
    func Round1_Finding4_HandleBackedDelegateExactSignature_BindsDirectlyWithoutSynthesizingAdapter() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace DirectDel5144 {\n" +
                "    public class Widget {\n" +
                "        public int Tag { get; }\n" +
                "        public Widget(int tag) { Tag = tag; }\n" +
                "    }\n" +
                "    public static class WidgetOps {\n" +
                "        public static Widget Identity(Widget w) => w;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "DirectDel5144Lib"
        )

        {
            using let mode = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            let mod_ = resolver.ImageSet!!.FindModule("DirectDel5144Lib")!!
            let widgetSym = RequireType(mod_, "DirectDel5144.Widget")
            Assert.Null(widgetSym.ClrType)

            let fnType = FunctionTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](widgetSym), widgetSym)
            Assert.Null(fnType.ClrType)
            let opsRefl = ResolveReflFromAssembly(resolver, "DirectDel5144Lib", "DirectDel5144.WidgetOps")
            let identityMethod = opsRefl.GetMethod("Identity")!!
            Assert.True(
                CallBindingHandleQueries.IsExactDelegateMethodSignature(
                    fnType,
                    identityMethod,
                    identityMethod.GetParameters(),
                    parameterOffset: 0,
                    resolver
                )
            )
        }

        // End-to-end mlc vs handles byte-identical PE parity (no extra adapter synthesized in handles mode).
        let source = "package DirectDelConsumer5144\n" +
            "import DirectDel5144\n" +
            "public func MakeIdentity() (Widget) -> Widget {\n" +
            "    let f (Widget) -> Widget = WidgetOps.Identity\n" +
            "    return f\n" +
            "}\n"

        var mlcBytes = Array.Empty[uint8]()
        var handlesBytes = Array.Empty[uint8]()
        {
            using let mlcMode = MetadataModel.Override(MetadataModelMode.Mlc)
            using let mlcResolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            mlcBytes = EmitDeterministicBytes(source, mlcResolver, assemblyName: "DirectDelConsumer5144")
        }
        {
            using let handlesMode = MetadataModel.Override(MetadataModelMode.Handles)
            using let handlesResolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            handlesBytes = EmitDeterministicBytes(source, handlesResolver, assemblyName: "DirectDelConsumer5144")
        }
        Assert.Equal(mlcBytes, handlesBytes)
        Assert.Equal(SHA256.HashData(mlcBytes), SHA256.HashData(handlesBytes))
    }

    @Fact
    func Round1_Finding5_InterfaceInheritedAwaitableMembers_ResolveFromReferenceOnlyDllWithNullability() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "using System.Runtime.CompilerServices;\n" +
                "namespace IfaceAwait5144 {\n" +
                "    public interface IAwaiterBase<T> : INotifyCompletion {\n" +
                "        bool IsCompleted { get; }\n" +
                "        T? GetResult();\n" +
                "    }\n" +
                "    public interface IAwaiterDerived<T> : IAwaiterBase<T> {}\n" +
                "    public interface IAwaitableBase<T> {\n" +
                "        IAwaiterDerived<T> GetAwaiter();\n" +
                "    }\n" +
                "    public interface IAwaitableDerived : IAwaitableBase<string> {}\n" +
                "}\n",
            assemblyName: "IfaceAwait5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("IfaceAwait5144Lib")!!
        let iAwaitableDerived = RequireType(mod_, "IfaceAwait5144.IAwaitableDerived")
        Assert.Null(iAwaitableDerived.ClrType)

        // Pure handle-backed resolution (references: nil) finds interface-inherited GetAwaiter/IsCompleted/GetResult
        // and preserves T? (`string?`) nullability.
        Assert.True(CallBindingHandleQueries.TryGetAwaitableResultType(iAwaitableDerived, out var awaited))
        Assert.True(awaited.IsStatedNullable)
        Assert.True(awaited.TryGetReferenceNullableUnderlying(out var inner))
        Assert.Equal(TypeSymbol.String, inner)

        // End-to-end compilation in handles mode binds and emits `await` cleanly.
        let source = "package IfaceAwaitConsumer5144\n" +
            "import System.Threading.Tasks\n" +
            "import IfaceAwait5144\n" +
            "public async func ReadMaybe(a IAwaitableDerived) Task[string?] {\n" +
            "    return await a\n" +
            "}\n"
        let bytes = EmitDeterministicBytes(source, resolver, assemblyName: "IfaceAwaitConsumer5144")
        Assert.NotEmpty(bytes)
    }

    @Fact
    func Round1_Finding6_InheritedClrBaseMethods_ResolveOnHandleBackedBaseFromReferenceOnlyDll() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace RemoteBase5144 {\n" +
                "    public class RemoteBase {\n" +
                "        public int BasePing() => 41;\n" +
                "        protected int ProtectedPong() => 1;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "RemoteBase5144Lib"
        )

        let source = "package RemoteSubConsumer5144\n" +
            "import RemoteBase5144\n" +
            "public class LocalSub : RemoteBase {\n" +
            "    public func CallOwn() int32 -> this.BasePing() + BasePing() + this.ProtectedPong() + base.BasePing()\n" +
            "}\n" +
            "public func CallExternal(sub LocalSub) int32 -> sub.BasePing() + sub.CallOwn()\n"

        // Direct API check: GetInheritedClrBaseType resolves reference-only handle-backed base when resolver is passed.
        {
            using let handlesMode = MetadataModel.Override(MetadataModelMode.Handles)
            using let handlesResolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            let bound = BindProgram(source, handlesResolver, assemblyName: "RemoteSubConsumer5144")
            let errors = bound.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error).ToArray()
            Assert.Empty(errors)
            let localSub = bound.Structs.Single((s StructSymbol) -> s.Name == "LocalSub")
            Assert.NotNull(localSub.ImportedBaseType)
            let resolvedBase = ExpressionBinder.GetInheritedClrBaseType(localSub, handlesResolver)
            Assert.NotNull(resolvedBase)
            Assert.Equal("RemoteBase5144.RemoteBase", resolvedBase!!.FullName)
        }

        // End-to-end mlc vs handles byte-identical PE parity.
        var mlcBytes = Array.Empty[uint8]()
        var handlesBytes = Array.Empty[uint8]()
        {
            using let mlcMode = MetadataModel.Override(MetadataModelMode.Mlc)
            using let mlcResolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            mlcBytes = EmitDeterministicBytes(source, mlcResolver, assemblyName: "RemoteSubConsumer5144")
        }
        {
            using let handlesMode = MetadataModel.Override(MetadataModelMode.Handles)
            using let handlesResolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            handlesBytes = EmitDeterministicBytes(source, handlesResolver, assemblyName: "RemoteSubConsumer5144")
        }
        Assert.Equal(mlcBytes, handlesBytes)
        Assert.Equal(SHA256.HashData(mlcBytes), SHA256.HashData(handlesBytes))
    }

    // -------------------------------------------------------------------------
    // 6. Round-2 Copilot review regression tests (Findings 1–5)
    // -------------------------------------------------------------------------

    @Fact
    func Round2_Finding1_MapWithHandleBackedKeyAndNullableValue_ProjectsDictionaryWithNullableInt32() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System.Collections.Generic;\n" +
                "namespace MapNullVal5144 {\n" +
                "    public class Widget {}\n" +
                "    public static class MapApi {\n" +
                "        public static int Take(Dictionary<Widget, int?> d) => d.Count;\n" +
                "        public static int Take(object o) => -1;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "MapNullVal5144Lib"
        )
        {
            using let mode = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            let mod_ = resolver.ImageSet!!.FindModule("MapNullVal5144Lib")!!
            let widgetSym = RequireType(mod_, "MapNullVal5144.Widget")
            Assert.Null(widgetSym.ClrType)

            let mapSym = MapTypeSymbol.Get(widgetSym, NullableTypeSymbol.Get(TypeSymbol.Int32))
            Assert.True(CallBindingHandleQueries.TryGetEffectiveReflectionType(mapSym, resolver, out var dictClr))
            let genArgs = dictClr.GetGenericArguments()
            Assert.Equal(2, genArgs.Length)
            Assert.Equal("MapNullVal5144.Widget", genArgs[0].FullName)
            Assert.True(NullableLifting.IsValueTypeNullableClr(genArgs[1]))
            Assert.Equal("System.Int32", NullableLifting.GetValueTypeNullableUnderlyingClr(genArgs[1])!!.FullName)
        }

        let source = "package MapNullValConsumer5144\n" +
            "import MapNullVal5144\n" +
            "public func Run() int32 {\n" +
            "    let m = map[Widget, int32?]{}\n" +
            "    return MapApi.Take(m)\n" +
            "}\n"

        var mlcBytes = Array.Empty[uint8]()
        var handlesBytes = Array.Empty[uint8]()
        {
            using let mlcMode = MetadataModel.Override(MetadataModelMode.Mlc)
            using let mlcResolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            mlcBytes = EmitDeterministicBytes(source, mlcResolver, assemblyName: "MapNullValConsumer5144")
        }
        {
            using let handlesMode = MetadataModel.Override(MetadataModelMode.Handles)
            using let handlesResolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            handlesBytes = EmitDeterministicBytes(source, handlesResolver, assemblyName: "MapNullValConsumer5144")
        }
        Assert.Equal(mlcBytes, handlesBytes)
        Assert.Equal(SHA256.HashData(mlcBytes), SHA256.HashData(handlesBytes))
    }

    @Fact
    func Round2_Finding2_DualGenericAddInterfaces_ReportNonUniqueCollectionElementType() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace DualAdd5144 {\n" +
                "    public interface IAdd<T> {\n" +
                "        void Add(T item);\n" +
                "    }\n" +
                "    public interface ICombined : IAdd<string>, IAdd<int> {}\n" +
                "    public interface ISingleAdd : IAdd<string> {}\n" +
                "}\n",
            assemblyName: "DualAdd5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("DualAdd5144Lib")!!
        let iCombined = RequireType(mod_, "DualAdd5144.ICombined")
        let iSingleAdd = RequireType(mod_, "DualAdd5144.ISingleAdd")
        Assert.Null(iCombined.ClrType)
        Assert.Null(iSingleAdd.ClrType)

        // Two distinct constructions (IAdd<string> and IAdd<int>) must NOT report a unique element type.
        Assert.False(CallBindingHandleQueries.TryGetMetadataCollectionElementType(iCombined, out _))

        // Single construction (IAdd<string>) reports string uniquely.
        Assert.True(CallBindingHandleQueries.TryGetMetadataCollectionElementType(iSingleAdd, out var elem))
        Assert.Equal(TypeSymbol.String, elem)
    }

    @Fact
    func Round2_Finding3_DependentDelegateConstraint_AcceptsHandleBackedICloneableAndISerializable() {
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = SampleReferences.CreateResolver()
        let set = resolver.ImageSet!!

        let iCloneable = RequireWellKnown(set, "System.ICloneable")
        let iSerializable = RequireWellKnown(set, "System.Runtime.Serialization.ISerializable")
        let iDisposable = RequireWellKnown(set, "System.IDisposable")
        Assert.Null(iCloneable.ClrType)
        Assert.Null(iSerializable.ClrType)
        Assert.Null(iDisposable.ClrType)

        Assert.True(CallBindingHandleQueries.IsMulticastDelegateAssignableTo(iCloneable))
        Assert.True(CallBindingHandleQueries.IsMulticastDelegateAssignableTo(iSerializable))
        Assert.False(CallBindingHandleQueries.IsMulticastDelegateAssignableTo(iDisposable))
    }

    @Fact
    func Round2_Finding4_NullableNumericWideningAndSignedTargetTieBreak_PreservedInBothModes() {
        let nullableInt32 = NullableTypeSymbol.Get(TypeSymbol.Int32)
        let nullableUInt32 = NullableTypeSymbol.Get(TypeSymbol.UInt32)
        let nullableInt64 = NullableTypeSymbol.Get(TypeSymbol.Int64)
        let nullableUInt16 = NullableTypeSymbol.Get(TypeSymbol.UInt16)

        // int32 -> int64? beats int32 -> float64
        Assert.Equal(
            -1,
            CallBindingHandleQueries.CompareNumericTargetsForSymbols(
                nullableInt64,
                TypeSymbol.Float64,
                TypeSymbol.Int32
            )
        )
        // uint16? -> int32? beats uint16? -> uint32? (signed target preference)
        Assert.Equal(
            -1,
            CallBindingHandleQueries.CompareNumericConversionTargetsForSymbols(
                nullableInt32,
                nullableUInt32,
                nullableUInt16
            )
        )

        let source = "package NullableNumericTieBreak5144\n" +
            "public func PickWiden(x int64?) int32 -> 1\n" +
            "public func PickWiden(x float64) int32 -> 2\n" +
            "public func PickSigned(x int32?) int32 -> 10\n" +
            "public func PickSigned(x uint32?) int32 -> 20\n" +
            "public func UseBoth(u uint16?) int32 -> PickWiden(42) + PickSigned(u)\n"

        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let modeOverride = MetadataModel.Override(mode)
            using let resolver = SampleReferences.CreateResolver()
            let bound = BindProgram(source, resolver, assemblyName: "NullableNumericTieBreak5144")
            let errors = bound.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error).ToArray()
            Assert.Empty(errors)

            let useBothEntry = bound.OrderedFunctions.Single(
                (kv KeyValuePair[FunctionSymbol, BoundBlockStatement]) -> kv.Key.Name == "UseBoth"
            )
            let calls = List[BoundCallExpression]()
            CollectBoundCalls(useBothEntry.Value, calls)
            let widenCall = calls.Single((c BoundCallExpression) -> c.Function.Name == "PickWiden")
            let signedCall = calls.Single((c BoundCallExpression) -> c.Function.Name == "PickSigned")
            Assert.True(
                widenCall.Function.Parameters[0].Type.TryGetValueNullableUnderlying(out var widenUnderlying) &&
                    widenUnderlying == TypeSymbol.Int64
            )
            Assert.True(
                signedCall.Function.Parameters[0].Type.TryGetValueNullableUnderlying(out var signedUnderlying) &&
                    signedUnderlying == TypeSymbol.Int32
            )
        }
    }

    @Fact
    func Round2_Finding5_SourceSliceWithImportedBase_PreservesBaseArrayErasureForGenericArg() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System.Collections.Generic;\n" +
                "namespace BaseErasure5144 {\n" +
                "    public class BaseItem {}\n" +
                "    public static class DictApi {\n" +
                "        public static int Accept<T>(Dictionary<string, T> d) => d.Count;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "BaseErasure5144Lib"
        )

        let source = "package BaseErasureConsumer5144\n" +
            "import BaseErasure5144\n" +
            "public class DerivedItem : BaseItem {}\n" +
            "public func Run() int32 -> DictApi.Accept[[]DerivedItem](map[string, []DerivedItem]{})\n"

        // Direct API check: NullableLifting.ResolveClrTypeForGenericArg must NOT erase []DerivedItem to object[].
        {
            using let handlesMode = MetadataModel.Override(MetadataModelMode.Handles)
            using let handlesResolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            let bound = BindProgram(source, handlesResolver, assemblyName: "BaseErasureConsumer5144")
            let errors = bound.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error).ToArray()
            Assert.Empty(errors)
            let derivedSym = bound.Structs.Single((s StructSymbol) -> s.Name == "DerivedItem")
            let sliceOfDerived = SliceTypeSymbol.Get(derivedSym)
            Assert.Null(NullableLifting.ResolveClrTypeForGenericArg(handlesResolver, sliceOfDerived))
        }

        // End-to-end mlc vs handles byte-identical PE parity.
        var mlcBytes = Array.Empty[uint8]()
        var handlesBytes = Array.Empty[uint8]()
        {
            using let mlcMode = MetadataModel.Override(MetadataModelMode.Mlc)
            using let mlcResolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            mlcBytes = EmitDeterministicBytes(source, mlcResolver, assemblyName: "BaseErasureConsumer5144")
        }
        {
            using let handlesMode = MetadataModel.Override(MetadataModelMode.Handles)
            using let handlesResolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            handlesBytes = EmitDeterministicBytes(source, handlesResolver, assemblyName: "BaseErasureConsumer5144")
        }
        Assert.Equal(mlcBytes, handlesBytes)
        Assert.Equal(SHA256.HashData(mlcBytes), SHA256.HashData(handlesBytes))
    }

    // -------------------------------------------------------------------------
    // 7. Round-3 Copilot review regression tests (exact composite projection
    //    without placeholder erasure)
    // -------------------------------------------------------------------------

    @Fact
    func Round3_Finding1_ExactGenericArgBridge_PreservesNestedMapAndTupleComposites_AndRejectsPlaceholders() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "using System.Collections.Generic;\n" +
                "namespace ExactBridge5144 {\n" +
                "    public class Widget {}\n" +
                "    public static class ExactApi {\n" +
                "        public static int TakeDict<T>(Dictionary<string, T> d) => d.Count;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "ExactBridge5144Lib"
        )
        {
            using let mode = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            let set = resolver.ImageSet!!
            let ctx = CompilationImportContext(set)
            let mod_ = set.FindModule("ExactBridge5144Lib")!!
            let widgetSym = RequireType(mod_, "ExactBridge5144.Widget")
            let listDef = RequireWellKnown(set, "System.Collections.Generic.List`1")
            let nullableStr = NullableTypeSymbol.Get(TypeSymbol.String)
            Assert.Null(widgetSym.ClrType)

            // 1. []map[Widget, string?] -> Dictionary<Widget, string>[] (NEVER object[])
            let sliceOfMap = SliceTypeSymbol.Get(MapTypeSymbol.Get(widgetSym, nullableStr))
            let rawProjectedSliceMap = NullableLifting.ResolveClrTypeForGenericArg(resolver, sliceOfMap)
            Assert.NotNull(rawProjectedSliceMap)
            let projectedSliceMap = rawProjectedSliceMap!!
            Assert.True(projectedSliceMap.IsSZArray)
            let mapElemClr = projectedSliceMap.GetElementType()!!
            Assert.True(mapElemClr.IsGenericType)
            Assert.Equal("System.Collections.Generic.Dictionary`2", mapElemClr.GetGenericTypeDefinition().FullName)
            let mapGenArgs = mapElemClr.GetGenericArguments()
            Assert.Equal("ExactBridge5144.Widget", mapGenArgs[0].FullName)
            Assert.Equal("System.String", mapGenArgs[1].FullName)

            // 2. List[(Widget, string?)] -> List<ValueTuple<Widget, string>> (NEVER List<object>)
            let tupleSym = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](widgetSym, nullableStr))
            let listOfTuple = ctx.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](tupleSym))
            let rawProjectedListTuple = NullableLifting.ResolveClrTypeForGenericArg(resolver, listOfTuple)
            Assert.NotNull(rawProjectedListTuple)
            let projectedListTuple = rawProjectedListTuple!!
            Assert.True(projectedListTuple.IsGenericType)
            Assert.Equal("System.Collections.Generic.List`1", projectedListTuple.GetGenericTypeDefinition().FullName)
            let listElemClr = projectedListTuple.GetGenericArguments()[0]
            Assert.True(listElemClr.IsGenericType)
            Assert.Equal("System.ValueTuple`2", listElemClr.GetGenericTypeDefinition().FullName)
            let tupleGenArgs = listElemClr.GetGenericArguments()
            Assert.Equal("ExactBridge5144.Widget", tupleGenArgs[0].FullName)
            Assert.Equal("System.String", tupleGenArgs[1].FullName)

            // 3. Composites containing an unprojectable/placeholder component MUST return null (never object[] / List<object>)
            let openTp = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
            let sliceOfOpenMap = SliceTypeSymbol.Get(MapTypeSymbol.Get(widgetSym, openTp))
            let listOfOpenTuple = ctx.GetConstructed(
                listDef,
                ImmutableArray.Create[TypeSymbol](
                    TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](widgetSym, openTp))
                )
            )
            Assert.Null(NullableLifting.ResolveClrTypeForGenericArg(resolver, sliceOfOpenMap))
            Assert.Null(NullableLifting.ResolveClrTypeForGenericArg(resolver, listOfOpenTuple))
            Assert.False(MetadataTypeSymbolQueries.TryGetExactReflectionType(sliceOfOpenMap, resolver, out _))
            Assert.False(MetadataTypeSymbolQueries.TryGetExactReflectionType(listOfOpenTuple, resolver, out _))
        }

        // End-to-end mlc vs handles byte-identical PE parity for explicit generic calls over []map[Widget, string?]
        // and List[(Widget, string?)].
        let source = "package ExactBridgeConsumer5144\n" +
            "import System.Collections.Generic\n" +
            "import ExactBridge5144\n" +
            "public func Run() int32 {\n" +
            "    let a = ExactApi.TakeDict[[]map[Widget, string?]](map[string, []map[Widget, string?]]{})\n" +
            "    let b = ExactApi.TakeDict[List[(Widget, string?)]](map[string, List[(Widget, string?)]]{})\n" +
            "    return a + b\n" +
            "}\n"

        var mlcBytes = Array.Empty[uint8]()
        var handlesBytes = Array.Empty[uint8]()
        {
            using let mlcMode = MetadataModel.Override(MetadataModelMode.Mlc)
            using let mlcResolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            mlcBytes = EmitDeterministicBytes(source, mlcResolver, assemblyName: "ExactBridgeConsumer5144")
        }
        {
            using let handlesMode = MetadataModel.Override(MetadataModelMode.Handles)
            using let handlesResolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            handlesBytes = EmitDeterministicBytes(source, handlesResolver, assemblyName: "ExactBridgeConsumer5144")
        }
        Assert.Equal(mlcBytes, handlesBytes)
        Assert.Equal(SHA256.HashData(mlcBytes), SHA256.HashData(handlesBytes))
    }

    // -------------------------------------------------------------------------
    // 8. Round-4 Copilot review regression tests (wrapper around symbolic
    //    ImportedTypeSymbol with erased backing + named-tuple awaiter result)
    // -------------------------------------------------------------------------

    @Fact
    func Round4_Finding1_SliceWrappingSymbolicImportedGenericWithErasedBacking_ProjectsExactNestedType() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" + "namespace SymWrap5144 {\n" + "    public class Widget {}\n" + "}\n",
            assemblyName: "SymWrap5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("SymWrap5144Lib")!!
        let widgetSym = RequireType(mod_, "SymWrap5144.Widget")
        let nullableWidget = NullableTypeSymbol.Get(widgetSym)
        Assert.Null(widgetSym.ClrType)

        // Construct a symbolic ImportedTypeSymbol for `List[Widget?]` whose cached ClrType is erased `List<object>`
        // and wrap it in `SliceTypeSymbol` (whose cached ClrType becomes `List<object>[]`).
        let openListClr = ResolveRefl(resolver, "System.Collections.Generic.List`1")
        let objClr = ResolveRefl(resolver, "System.Object")
        let erasedListClr = openListClr.MakeGenericType(objClr)
        let symbolicListOfWidget = ImportedTypeSymbol.GetConstructed(
            erasedListClr,
            openListClr,
            ImmutableArray.Create[TypeSymbol](nullableWidget)
        )
        let sliceOfSymbolicList = SliceTypeSymbol.Get(symbolicListOfWidget)
        Assert.NotNull(sliceOfSymbolicList.ClrType)

        // Exact projection must recursively reconstruct `List<Widget>[]`, NEVER return cached `List<object>[]`.
        Assert.True(
            MetadataTypeSymbolQueries.TryGetExactReflectionType(sliceOfSymbolicList, resolver, out var exactClr)
        )
        Assert.True(exactClr.IsSZArray)
        let elemClr = exactClr.GetElementType()!!
        Assert.True(elemClr.IsGenericType)
        Assert.Equal("System.Collections.Generic.List`1", elemClr.GetGenericTypeDefinition().FullName)
        Assert.Equal("SymWrap5144.Widget", elemClr.GetGenericArguments()[0].FullName)

        // And when the symbolic ImportedTypeSymbol holds an unprojectable type parameter, exact projection MUST fail
        // rather than returning cached `List<object>[]`.
        let openTp = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let symbolicListOfOpenTp = ImportedTypeSymbol.GetConstructed(
            erasedListClr,
            openListClr,
            ImmutableArray.Create[TypeSymbol](openTp)
        )
        let sliceOfOpenList = SliceTypeSymbol.Get(symbolicListOfOpenTp)
        Assert.False(MetadataTypeSymbolQueries.TryGetExactReflectionType(sliceOfOpenList, resolver, out _))
    }

    @Fact
    func Round4_Finding2_CustomAwaiterReturningNamedTuple_PreservesElementNamesWithMlcParity() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "using System.Runtime.CompilerServices;\n" +
                "namespace TupleAwait5144 {\n" +
                "    public class NamedTupleAwaiter : INotifyCompletion {\n" +
                "        public bool IsCompleted => true;\n" +
                "        public void OnCompleted(Action continuation) {}\n" +
                "        public (int Count, string Name) GetResult() => (3, \"ok\");\n" +
                "    }\n" +
                "    public class NamedTupleAwaitable {\n" +
                "        public NamedTupleAwaiter GetAwaiter() => new();\n" +
                "    }\n" +
                "    public class GenericTupleAwaiter<T> : INotifyCompletion {\n" +
                "        public bool IsCompleted => true;\n" +
                "        public void OnCompleted(Action continuation) {}\n" +
                "        public T GetResult() => default!;\n" +
                "    }\n" +
                "    public class IndirectNamedTupleAwaitable {\n" +
                "        public GenericTupleAwaiter<(int Rows, string Label)> GetAwaiter() => new();\n" +
                "    }\n" +
                "}\n",
            assemblyName: "TupleAwait5144Lib"
        )

        {
            using let mode = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            let mod_ = resolver.ImageSet!!.FindModule("TupleAwait5144Lib")!!
            let directAwaitable = RequireType(mod_, "TupleAwait5144.NamedTupleAwaitable")
            let indirectAwaitable = RequireType(mod_, "TupleAwait5144.IndirectNamedTupleAwaitable")
            Assert.Null(directAwaitable.ClrType)
            Assert.Null(indirectAwaitable.ClrType)

            Assert.True(CallBindingHandleQueries.TryGetAwaitableResultType(directAwaitable, out var directResult))
            let directTuple = Assert.IsType[TupleTypeSymbol](directResult)
            Assert.Equal([]string? {"Count", "Name"}, directTuple.ElementNames)

            Assert.True(CallBindingHandleQueries.TryGetAwaitableResultType(indirectAwaitable, out var indirectResult))
            let indirectTuple = Assert.IsType[TupleTypeSymbol](indirectResult)
            Assert.Equal([]string? {"Rows", "Label"}, indirectTuple.ElementNames)
        }

        let paritySource = "package TupleAwaitConsumer5144\n" +
            "import System.Threading.Tasks\n" +
            "import TupleAwait5144\n" +
            "public async func ReadNamed(a NamedTupleAwaitable) Task[int32] {\n" +
            "    let r1 = await a\n" +
            "    return r1.Count + r1.Name.Length\n" +
            "}\n"

        var mlcBytes = Array.Empty[uint8]()
        var handlesBytes = Array.Empty[uint8]()
        {
            using let mlcMode = MetadataModel.Override(MetadataModelMode.Mlc)
            using let mlcResolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            mlcBytes = EmitDeterministicBytes(paritySource, mlcResolver, assemblyName: "TupleAwaitConsumer5144")
        }
        {
            using let handlesMode = MetadataModel.Override(MetadataModelMode.Handles)
            using let handlesResolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            handlesBytes = EmitDeterministicBytes(paritySource, handlesResolver, assemblyName: "TupleAwaitConsumer5144")
        }
        Assert.Equal(mlcBytes, handlesBytes)
        Assert.Equal(SHA256.HashData(mlcBytes), SHA256.HashData(handlesBytes))
    }

    @Fact
    func CiRegression_AsOperator_AllowsStructConstrainedTypeParameter_AndRejectsImportedValueType() {
        let source = "package AsStructTp5144\n" +
            "import System\n" +
            "public class Box[T struct] {\n" +
            "    public func Cast(x T?) T? -> x as T\n" +
            "}\n"

        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let modeOverride = MetadataModel.Override(mode)
            using let resolver = SampleReferences.CreateResolver()
            let bound = BindProgram(source, resolver, assemblyName: "AsStructTp5144")
            let errors = bound.Diagnostics.Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error).ToArray()
            Assert.Empty(errors)
        }

        // Imported non-nullable value types (e.g. DateTime) still report GS0270.
        let badSource = "package AsDateTime5144\n" +
            "import System\n" +
            "public func Bad(o object) DateTime? -> o as DateTime\n"
        for mode in[]MetadataModelMode{MetadataModelMode.Mlc, MetadataModelMode.Handles} {
            using let modeOverride = MetadataModel.Override(mode)
            using let resolver = SampleReferences.CreateResolver()
            let bound = BindProgram(badSource, resolver, assemblyName: "AsDateTime5144")
            Assert.Contains(bound.Diagnostics, (d Diagnostic) -> d.Id == "GS0270")
        }
    }

    // -------------------------------------------------------------------------
    // 9. Round-5 Copilot review regression tests (callback bypass, receiver-
    //    dependent handle-backed constraints, and rank-1 non-SZ ImportedTypeSymbol)
    // -------------------------------------------------------------------------

    @Fact
    func Round5_Finding1_TryResolveGenericArgReflectionType_ProjectsSymbolicSliceOfListBeforeCallback() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" + "namespace CallbackWrap5144 {\n" + "    public class Widget {}\n" + "}\n",
            assemblyName: "CallbackWrap5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("CallbackWrap5144Lib")!!
        let widgetSym = RequireType(mod_, "CallbackWrap5144.Widget")
        let nullableWidget = NullableTypeSymbol.Get(widgetSym)
        Assert.Null(widgetSym.ClrType)

        let openListClr = ResolveRefl(resolver, "System.Collections.Generic.List`1")
        let objClr = ResolveRefl(resolver, "System.Object")
        let erasedListClr = openListClr.MakeGenericType(objClr)
        let symbolicListOfWidget = ImportedTypeSymbol.GetConstructed(
            erasedListClr,
            openListClr,
            ImmutableArray.Create[TypeSymbol](nullableWidget)
        )
        let sliceOfSymbolicList = SliceTypeSymbol.Get(symbolicListOfWidget)
        Assert.NotNull(sliceOfSymbolicList.ClrType)

        // Even with a callback that naively returns cached erased ClrType (`List<object>[]`),
        // TryResolveGenericArgReflectionType AND NullableLifting.ResolveClrTypeForGenericArg must
        // recursively project `List<Widget>[]`.
        let naiveCallback = (t TypeSymbol) -> t.ClrType
        Assert.True(
            CallBindingHandleQueries.TryResolveGenericArgReflectionType(
                sliceOfSymbolicList,
                naiveCallback,
                resolver,
                out var resolved
            )
        )
        Assert.True(resolved.IsSZArray)
        let elemClr = resolved.GetElementType()!!
        Assert.Equal("System.Collections.Generic.List`1", elemClr.GetGenericTypeDefinition().FullName)
        Assert.Equal("CallbackWrap5144.Widget", elemClr.GetGenericArguments()[0].FullName)

        let viaNullableLifting = NullableLifting.ResolveClrTypeForGenericArg(resolver, sliceOfSymbolicList)
        Assert.NotNull(viaNullableLifting)
        Assert.Equal(
            "CallbackWrap5144.Widget",
            viaNullableLifting!!.GetElementType()!!.GetGenericArguments()[0].FullName
        )

        // Argument projection (`TryGetEffectiveReflectionType` / `GetEffectiveReflectionTypeOrNull`)
        // must NOT return cached erased `List<object>[]`.
        Assert.True(
            CallBindingHandleQueries.TryGetEffectiveReflectionType(
                sliceOfSymbolicList,
                resolver,
                out var effectiveExact,
                allowSymbolicErasure: false
            )
        )
        Assert.True(effectiveExact.IsSZArray)
        Assert.Equal("CallbackWrap5144.Widget", effectiveExact.GetElementType()!!.GetGenericArguments()[0].FullName)

        let effectiveErased = CallBindingHandleQueries.GetEffectiveReflectionTypeOrNull(
            sliceOfSymbolicList,
            resolver,
            allowSymbolicErasure: true
        )
        Assert.NotNull(effectiveErased)
        Assert.Equal("CallbackWrap5144.Widget", effectiveErased!!.GetElementType()!!.GetGenericArguments()[0].FullName)

        // Receiver projection (`TryGetUnwrappedReflectionType` / `MemberLookupHandleQueries.TryGetReflectionType` /
        // `TryGetReflectionTypeExtended`) must also project `List<Widget>[]`, including through stated-nullable wrappers.
        let nullableSliceOfSymbolicList = NullableTypeSymbol.Get(sliceOfSymbolicList)
        Assert.True(
            CallBindingHandleQueries.TryGetUnwrappedReflectionType(
                sliceOfSymbolicList,
                resolver,
                out var unwrappedExact,
                allowSymbolicErasure: false
            )
        )
        Assert.True(unwrappedExact.IsSZArray)
        Assert.Equal("CallbackWrap5144.Widget", unwrappedExact.GetElementType()!!.GetGenericArguments()[0].FullName)

        Assert.True(
            CallBindingHandleQueries.TryGetUnwrappedReflectionType(
                nullableSliceOfSymbolicList,
                resolver,
                out var unwrappedNullable,
                allowSymbolicErasure: true
            )
        )
        Assert.True(unwrappedNullable.IsSZArray)
        Assert.Equal("CallbackWrap5144.Widget", unwrappedNullable.GetElementType()!!.GetGenericArguments()[0].FullName)

        Assert.True(
            MemberLookupHandleQueries.TryGetReflectionType(
                sliceOfSymbolicList,
                resolver,
                out var memberLookupExact,
                allowSymbolicErasure: false
            )
        )
        Assert.Equal("CallbackWrap5144.Widget", memberLookupExact.GetElementType()!!.GetGenericArguments()[0].FullName)
    }

    @Fact
    func Round5_Finding2_SatisfiesMethodConstraintsWithReceiver_HandlesReferenceOnlyHandleBackedArgsWithAndWithoutResolver() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace RecvConstraint5144 {\n" +
                "    public interface ITag<T> {}\n" +
                "    public class Widget {}\n" +
                "    public class Other {}\n" +
                "    public class Holder : ITag<Widget> {}\n" +
                "    public class WrongHolder : ITag<Other> {}\n" +
                "    public class Host<T, TExtra> {\n" +
                "        public static int M<U>() where U : ITag<T> => 1;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "RecvConstraint5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("RecvConstraint5144Lib")!!
        let widgetSym = RequireType(mod_, "RecvConstraint5144.Widget")
        let holderSym = RequireType(mod_, "RecvConstraint5144.Holder")
        let wrongHolderSym = RequireType(mod_, "RecvConstraint5144.WrongHolder")
        let nullableStr = NullableTypeSymbol.Get(TypeSymbol.String)
        Assert.Null(widgetSym.ClrType)
        Assert.Null(holderSym.ClrType)
        Assert.Null(wrongHolderSym.ClrType)

        let openHostRefl = ResolveReflFromAssembly(resolver, "RecvConstraint5144Lib", "RecvConstraint5144.Host`2")
        let openMRefl = openHostRefl.GetMethod("M")!!
        let receiverArgs = ImmutableArray.Create[TypeSymbol](widgetSym, nullableStr)

        // 1. With active ReferenceResolver threaded: Holder satisfies ITag<Widget>, WrongHolder is rejected.
        Assert.True(
            ClrOverloadResolution.SatisfiesMethodConstraintsWithReceiver(
                openHostRefl,
                receiverArgs,
                openMRefl,
                ImmutableArray.Create[TypeSymbol?](holderSym),
                resolver
            )
        )
        Assert.False(
            ClrOverloadResolution.SatisfiesMethodConstraintsWithReceiver(
                openHostRefl,
                receiverArgs,
                openMRefl,
                ImmutableArray.Create[TypeSymbol?](wrongHolderSym),
                resolver
            )
        )

        // 2. Even WITHOUT a ReferenceResolver (placeholder fallback to System.Object), symbolic constraint checking
        //    must NOT be skipped: Holder still satisfies ITag<Widget>, and WrongHolder is still rejected.
        Assert.True(
            ClrOverloadResolution.SatisfiesMethodConstraintsWithReceiver(
                openHostRefl,
                receiverArgs,
                openMRefl,
                ImmutableArray.Create[TypeSymbol?](holderSym)
            )
        )
        Assert.False(
            ClrOverloadResolution.SatisfiesMethodConstraintsWithReceiver(
                openHostRefl,
                receiverArgs,
                openMRefl,
                ImmutableArray.Create[TypeSymbol?](wrongHolderSym)
            )
        )

        // 3. End-to-end G# call in Handles mode: Host[Widget, string?].M[Holder]() binds cleanly and WrongHolder fails.
        let okBound = BindProgram(
            "package demo\n" +
                "import RecvConstraint5144\n" +
                "public func CallOk() int32 -> Host[Widget, string?].M[Holder]()\n",
            resolver,
            "Round5Finding2Ok"
        )
        Assert.Empty(okBound.Diagnostics.Where((d Diagnostic) -> d.IsError))

        let badBound = BindProgram(
            "package demo\n" +
                "import RecvConstraint5144\n" +
                "public func CallBad() int32 -> Host[Widget, string?].M[WrongHolder]()\n",
            resolver,
            "Round5Finding2Bad"
        )
        Assert.NotEmpty(badBound.Diagnostics.Where((d Diagnostic) -> d.IsError))
    }

    @Fact
    func Round5_Finding3_RankOneNonSzImportedArray_ProjectsExactElementTypeInsteadOfCachedObjectPlaceholder() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" + "namespace NonSzArr5144 {\n" + "    public class Widget {}\n" + "}\n",
            assemblyName: "NonSzArr5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("NonSzArr5144Lib")!!
        let widgetSym = RequireType(mod_, "NonSzArr5144.Widget")
        Assert.Null(widgetSym.ClrType)

        let objClr = ResolveRefl(resolver, "System.Object")
        let nonSzWidget = MemberLookup.ConstructRankOneNonSzArray(widgetSym, objClr)
        Assert.NotNull(nonSzWidget.ClrType)
        Assert.Equal("System.Object", nonSzWidget.ClrType!!.GetElementType()!!.FullName)

        // Exact projection must reconstruct `Widget[*]` (rank-1 non-SZ array), NOT cached `object[*]`.
        Assert.True(MetadataTypeSymbolQueries.TryGetExactReflectionType(nonSzWidget, resolver, out var exactNonSz))
        Assert.True(exactNonSz.IsArray)
        Assert.False(exactNonSz.IsSZArray)
        Assert.Equal(1, exactNonSz.GetArrayRank())
        Assert.Equal("NonSzArr5144.Widget", exactNonSz.GetElementType()!!.FullName)

        let rawViaNullableLifting = NullableLifting.ResolveClrTypeForGenericArg(resolver, nonSzWidget)
        Assert.NotNull(rawViaNullableLifting)
        let viaNullableLifting = rawViaNullableLifting!!
        Assert.False(viaNullableLifting.IsSZArray)
        Assert.Equal("NonSzArr5144.Widget", viaNullableLifting.GetElementType()!!.FullName)

        // Open type parameter inside rank-1 non-SZ array MUST fail exact projection (never return `object[*]`).
        let openTp = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
        let nonSzOpen = MemberLookup.ConstructRankOneNonSzArray(openTp, objClr)
        Assert.False(MetadataTypeSymbolQueries.TryGetExactReflectionType(nonSzOpen, resolver, out _))
    }

    // -------------------------------------------------------------------------
    // 10. Round-6 Copilot review regression tests (queue-exhaustion & depth-limit
    //     fail-closed guards, and mixed handle-backed/source imported generics)
    // -------------------------------------------------------------------------

    @Fact
    func Round6_Finding1_MetadataCollectionElementType_FailsClosedWhenHierarchyQueueExceedsLimit() {
        let sb = System.Text.StringBuilder()
        sb.AppendLine("#nullable enable")
        sb.AppendLine("namespace CollLimit5144 {")
        sb.AppendLine("    public interface IAddInt { void Add(int x); }")
        sb.AppendLine("    public interface IAddStr { void Add(string x); }")
        for var i = 0; i < 255; i++ {
            sb.AppendLine("    public interface IM${i} {}")
        }
        sb.Append("    public interface IOverflow : IAddInt")
        for var i = 0; i < 255; i++ {
            sb.Append(", IM${i}")
        }
        sb.AppendLine(", IAddStr {}")
        sb.AppendLine("}")

        using let fixture = CSharpFixture(sb.ToString(), assemblyName: "CollLimit5144Lib")
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("CollLimit5144Lib")!!
        let overflowIface = RequireType(mod_, "CollLimit5144.IOverflow")
        Assert.Null(overflowIface.ClrType)

        // With 257 base interfaces (> 256 step limit), the queue is not exhausted before hitting the
        // limit so IAddStr remains unexamined; TryGetMetadataCollectionElementType must fail closed
        // instead of reporting `int` as a unique element type.
        Assert.False(CallBindingHandleQueries.TryGetMetadataCollectionElementType(overflowIface, out _))
    }

    @Fact
    func Round6_Finding2_ContainsHandleBackedSymbol_FailsClosedAtDepthLimit() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" + "namespace DepthWrap5144 {\n" + "    public class Widget {}\n" + "}\n",
            assemblyName: "DepthWrap5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let mod_ = resolver.ImageSet!!.FindModule("DepthWrap5144Lib")!!
        let widgetSym = RequireType(mod_, "DepthWrap5144.Widget")
        let nullableWidget = NullableTypeSymbol.Get(widgetSym)

        let openListClr = ResolveRefl(resolver, "System.Collections.Generic.List`1")
        let objClr = ResolveRefl(resolver, "System.Object")
        let erasedListClr = openListClr.MakeGenericType(objClr)
        var wrapped TypeSymbol = ImportedTypeSymbol.GetConstructed(
            erasedListClr,
            openListClr,
            ImmutableArray.Create[TypeSymbol](nullableWidget)
        )
        for var i = 0; i < MetadataTypeSymbolQueries.MaxExactProjectionDepth; i++ {
            wrapped = SliceTypeSymbol.Get(wrapped)
        }
        Assert.NotNull(wrapped.ClrType)

        // At depth exhaustion (>= MaxExactProjectionDepth), ContainsHandleBackedSymbol must fail closed (true) so
        // exact argument & receiver projection reject cached erased `List<object>` array backing.
        Assert.True(MetadataTypeSymbolQueries.ContainsHandleBackedSymbol(wrapped))
        Assert.False(
            CallBindingHandleQueries.TryGetEffectiveReflectionType(
                wrapped,
                resolver,
                out _,
                allowSymbolicErasure: false
            )
        )
        Assert.False(
            CallBindingHandleQueries.TryGetUnwrappedReflectionType(
                wrapped,
                resolver,
                out _,
                allowSymbolicErasure: false
            )
        )

        // Legitimately deep non-handle-backed generic types within G#'s fixed-array ABI budget (e.g. 100 levels)
        // must NOT trigger false-positive depth exhaustion.
        var deepNonHandle TypeSymbol = TypeSymbol.Int32
        for var i = 0; i < 100; i++ {
            deepNonHandle = ImportedTypeSymbol.GetConstructed(
                erasedListClr,
                openListClr,
                ImmutableArray.Create[TypeSymbol](deepNonHandle)
            )
        }
        Assert.False(MetadataTypeSymbolQueries.ContainsHandleBackedSymbol(deepNonHandle))
        Assert.True(MemberLookupHandleQueries.TryGetReflectionType(deepNonHandle, resolver, out var deepClr))
        Assert.NotNull(deepClr)
    }

    @Fact
    func Round6_Finding3_And_Finding4_MixedHandleBackedAndSourceImportedGeneric_BindsReceiverCallsAndArgumentOverloads() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" + "namespace MixedGeneric5144 {\n" + "    public class Widget {}\n" + "}\n",
            assemblyName: "MixedGeneric5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})

        let bound = BindProgram(
            "package demo\n" +
                "import System.Collections.Generic\n" +
                "import MixedGeneric5144\n" +
                "public class Local {\n" +
                "    public var Tag int32\n" +
                "}\n" +
                "public func UseMixed(\n" +
                "    dict Dictionary[Widget, Local],\n" +
                "    maybeDict Dictionary[Widget, Local]?,\n" +
                "    w Widget,\n" +
                "    loc Local,\n" +
                "    sink List[object]\n" +
                ") int32 {\n" +
                "    dict.Clear()\n" +
                "    dict.Add(w, loc)\n" +
                "    sink.Add(dict)\n" +
                "    if maybeDict != nil {\n" +
                "        sink.Add(maybeDict!!)\n" +
                "    }\n" +
                "    let found Local = dict[w]\n" +
                "    return found.Tag\n" +
                "}\n",
            resolver,
            "Round6MixedGeneric5144"
        )
        Assert.Empty(bound.Diagnostics.Where((d Diagnostic) -> d.IsError))
    }

    @Fact
    func Round7_Finding1_SharedGenericDag_ProjectsInLinearTimeViaMemoization() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace SharedDag5144 {\n" +
                "    public class Widget {}\n" +
                "    public class Pair<A, B> {\n" +
                "        public void Add(A item) {}\n" +
                "    }\n" +
                "}\n",
            assemblyName: "SharedDag5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let imageSet = resolver.ImageSet!!
        let mod_ = imageSet.FindModule("SharedDag5144Lib")!!
        let widgetSym = RequireType(mod_, "SharedDag5144.Widget")
        let pairDef = RequireType(mod_, "SharedDag5144.Pair`2")
        let ctx = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, widgetSym)

        // Build a 30-level shared diamond DAG: P0 = Widget; Pn = Pair[P(n-1), P(n-1)].
        // Without per-request memoization and avoiding redundant reflection remapping,
        // this requires 2^31 - 1 (~2.1B) calls and would hang; with memoization it takes ~31 calls.
        var prevDagNode TypeSymbol = widgetSym
        var dagNode TypeSymbol = widgetSym
        for var i = 0; i < 30; i++ {
            prevDagNode = dagNode
            dagNode = ctx.GetConstructed(pairDef, ImmutableArray.Create[TypeSymbol](dagNode, dagNode))
        }

        // ADR-0238: an exponential walk of the 2^30-leaf DAG never finishes; the guard stops it.
        CompilerEventRecorder.RunWithinHangGuard(
            "30-level shared DAG projection",
            () -> {
                Assert.True(MetadataTypeSymbolQueries.ContainsHandleBackedSymbol(dagNode))
                Assert.True(CallBindingHandleQueries.HasConcreteClrBacking(dagNode))
                Assert.False(CallBindingHandleQueries.IsErasedWithoutImportedClrBacking(dagNode))
                Assert.True(CallBindingHandleQueries.TryGetMetadataCollectionElementType(dagNode, out var dagElem))
                Assert.Same(prevDagNode, dagElem)
                Assert.True(MetadataTypeSymbolQueries.TryGetExactReflectionType(dagNode, resolver, out var exactDagClr))
                Assert.True(
                    CallBindingHandleQueries.TryGetEffectiveReflectionType(
                        dagNode,
                        resolver,
                        out var effectiveDagClr,
                        allowSymbolicErasure: false
                    )
                )
                Assert.True(
                    CallBindingHandleQueries.TryGetUnwrappedReflectionType(
                        dagNode,
                        resolver,
                        out var unwrappedDagClr,
                        allowSymbolicErasure: false
                    )
                )
                Assert.True(
                    CallBindingHandleQueries.TryGetReflectionTypeExtended(
                        dagNode,
                        resolver,
                        out var extendedDagClr,
                        allowSymbolicErasure: true
                    )
                )

                // Also test a 30-level shared DAG rooted at a source type parameter: HasConcreteClrBacking &
                // TryGetExactReflectionType return false in linear time, while erased reflection projection succeeds.
                let openTp = TypeParameterSymbol("T", 0, TypeParameterConstraint.Any, TypeParameterVariance.None)
                var erasedDagNode TypeSymbol = openTp
                for var i = 0; i < 30; i++ {
                    erasedDagNode = ctx.GetConstructed(
                        pairDef,
                        ImmutableArray.Create[TypeSymbol](erasedDagNode, erasedDagNode)
                    )
                }
                Assert.False(CallBindingHandleQueries.HasConcreteClrBacking(erasedDagNode))
                Assert.False(MetadataTypeSymbolQueries.TryGetExactReflectionType(erasedDagNode, resolver, out _))
                Assert.True(
                    MetadataTypeSymbolQueries.TryGetReflectionType(
                        erasedDagNode,
                        resolver,
                        out var erasedDagClr,
                        allowSymbolicErasure: true
                    )
                )
                Assert.True(
                    CallBindingHandleQueries.TryGetReflectionTypeExtended(
                        erasedDagNode,
                        resolver,
                        out var extendedErasedDagClr,
                        allowSymbolicErasure: true
                    )
                )

                // Also test a 30-level tuple-bearing erased shared DAG through TryGetReflectionTypeExtended
                // (exercises both DAG-aware TypeSymbol.ContainsTupleType and memoized TryBuildTuplePreservingReflectionType).
                var tupleDagNode TypeSymbol = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](widgetSym, openTp))
                for var i = 0; i < 30; i++ {
                    tupleDagNode = ctx.GetConstructed(
                        pairDef,
                        ImmutableArray.Create[TypeSymbol](tupleDagNode, tupleDagNode)
                    )
                }
                Assert.True(TypeSymbol.ContainsTupleType(tupleDagNode))
                Assert.True(
                    CallBindingHandleQueries.TryGetReflectionTypeExtended(
                        tupleDagNode,
                        resolver,
                        out var tupleDagClr,
                        allowSymbolicErasure: true
                    )
                )

                // Verify exact projected reflection shape down to level 0 without losing Widget or sharing structure.
                var cursor Type = exactDagClr
                for var i = 0; i < 30; i++ {
                    Assert.Equal("SharedDag5144.Pair`2", cursor.GetGenericTypeDefinition().FullName)
                    let pairArgs = cursor.GetGenericArguments()
                    Assert.Same(pairArgs[0], pairArgs[1])
                    cursor = pairArgs[0]
                }
                Assert.Equal("SharedDag5144.Widget", cursor.FullName)
                Assert.Same(exactDagClr.GetGenericTypeDefinition(), effectiveDagClr.GetGenericTypeDefinition())
                Assert.Same(exactDagClr.GetGenericTypeDefinition(), unwrappedDagClr.GetGenericTypeDefinition())
                Assert.Same(exactDagClr.GetGenericTypeDefinition(), extendedDagClr.GetGenericTypeDefinition())
                Assert.Equal("SharedDag5144.Pair`2", erasedDagClr.GetGenericTypeDefinition().FullName)
                Assert.Equal("SharedDag5144.Pair`2", extendedErasedDagClr.GetGenericTypeDefinition().FullName)
                Assert.Equal("SharedDag5144.Pair`2", tupleDagClr.GetGenericTypeDefinition().FullName)

                // Depth-limit preservation in HasConcreteClrBacking: exceeding MaxExactProjectionDepth still fails closed.
                var overDepth TypeSymbol = widgetSym
                for var i = 0; i < MetadataTypeSymbolQueries.MaxExactProjectionDepth; i++ {
                    overDepth = SliceTypeSymbol.Get(overDepth)
                }
                Assert.False(CallBindingHandleQueries.HasConcreteClrBacking(overDepth))
            }
        )
    }

    @Fact
    func Round8_Findings2Through5_MixedHandleBackedAndSource_NativeSliceManagedRefMultiIndexerAndDelegates() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace MixedSurface5144 {\n" +
                "    public class Widget {}\n" +
                "    public class Grid<TKey, TVal> {\n" +
                "        private TVal _last = default!;\n" +
                "        public TVal this[TKey key, int row] { get => _last; set => _last = value; }\n" +
                "    }\n" +
                "    public delegate TOut Mapper<TIn, TOut>(TIn input);\n" +
                "    public class Holder<TIn, TOut> {\n" +
                "        public Mapper<TIn, TOut>[] Items { get; } = System.Array.Empty<Mapper<TIn, TOut>>();\n" +
                "        public static Mapper<TIn, TOut>[] Shared { get; } = System.Array.Empty<Mapper<TIn, TOut>>();\n" +
                "        public Mapper<TIn, TOut> Get() => Items[0];\n" +
                "    }\n" +
                "}\n",
            assemblyName: "MixedSurface5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        let valuesAsmPath = Path.Combine(AppContext.BaseDirectory, "Gsharp.Runtime.Values.dll")
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath, valuesAsmPath})

        let bound = BindProgram(
            "package demo\n" +
                "import System.Collections.Generic\n" +
                "import MixedSurface5144\n" +
                "public class Local {\n" +
                "    public var Tag int32\n" +
                "}\n" +
                "public func ExerciseAll(\n" +
                "    s1 slice[Dictionary[Widget, Local]],\n" +
                "    s2 slice[Dictionary[Widget, Local]],\n" +
                "    h1 managed[Dictionary[Widget, Local]],\n" +
                "    h2 managed[Dictionary[Widget, Local]],\n" +
                "    grid Grid[Widget, Local],\n" +
                "    mapper Mapper[Widget, Local],\n" +
                "    holder Holder[Widget, Local],\n" +
                "    w Widget,\n" +
                "    loc Local\n" +
                ") int32 {\n" +
                "    let sameSlice = s1 == s2\n" +
                "    let diffSlice = s1 != s2\n" +
                "    let sameHandle = h1 == h2\n" +
                "    let diffHandle = h1 != h2\n" +
                "    (*h1).Clear()\n" +
                "    grid[w, 0] = loc\n" +
                "    let r1 Local = mapper(w)\n" +
                "    let r2 Local = holder.Get()(w)\n" +
                "    let r3 Local = holder.Items[0](w)\n" +
                "    let r4 Local = Holder[Widget, Local].Shared[0](w)\n" +
                "    if sameSlice || diffSlice || sameHandle || diffHandle {\n" +
                "        return r1.Tag + r2.Tag + r3.Tag + r4.Tag\n" +
                "    }\n" +
                "    return 0\n" +
                "}\n",
            resolver,
            "Round8MixedSurface5144"
        )
        let round8Errors = bound
            .Diagnostics
            .Where((d Diagnostic) -> d.IsError)
            .Select(
                (d Diagnostic) -> "${d.Location.StartLine + 1}:${d.Location.StartCharacter + 1} ${d.Id}: ${d.Message}"
            )
            .ToArray()
        Assert.True(round8Errors.Length == 0, string.Join("\n", round8Errors))
    }

    @Fact
    func Round9_Finding1_NullableMixedImportedDelegateConditionalCall_EmitsNominalMapperInvoke() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace CondDel5144 {\n" +
                "    public class Widget {}\n" +
                "    public delegate TOut Mapper<TIn, TOut>(TIn input);\n" +
                "}\n",
            assemblyName: "CondDel5144Lib"
        )
        let source = "package demo\n" +
            "import CondDel5144\n" +
            "public class Local {\n" +
            "    public var Tag int32\n" +
            "}\n" +
            "public func CallMaybe(m Mapper[Widget, Local]?, w Widget) Local? -> m?(w)\n"

        var handlesBytes []uint8
        {
            using let _ = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            let bound = BindProgram(source, resolver, "Round9CondDel5144")
            let errors = bound
                .Diagnostics
                .Where((d Diagnostic) -> d.IsError)
                .Select((d Diagnostic) -> "${d.Id}: ${d.Message}")
                .ToArray()
            Assert.True(errors.Length == 0, string.Join("\n", errors))
            handlesBytes = EmitDeterministicBytes(source, resolver, "Round9CondDel5144")
        }

        var mlcBytes []uint8
        {
            using let _ = MetadataModel.Override(MetadataModelMode.Mlc)
            using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            mlcBytes = EmitDeterministicBytes(source, resolver, "Round9CondDel5144")
        }

        // Byte-identical PE parity between Handles and Mlc.
        Assert.Equal(mlcBytes, handlesBytes)

        // Inspect emitted PE metadata: must reference `CondDel5144.Mapper`2` + `Invoke` MemberRef
        // and MUST NOT reference `System.Func`2` (which would indicate a broken BoundIndirectCallExpression).
        using let peStream = MemoryStream(handlesBytes, writable: false)
        using let peReader = System.Reflection.PortableExecutable.PEReader(peStream)
        let mdReader = System.Reflection.Metadata.PEReaderExtensions.GetMetadataReader(peReader)
        var sawMapperTypeRef = false
        var sawFunc2TypeRef = false
        for typeRefHandle in mdReader.TypeReferences {
            let tr = mdReader.GetTypeReference(typeRefHandle)
            let ns = mdReader.GetString(tr.Namespace)
            let name = mdReader.GetString(tr.Name)
            if ns == "CondDel5144" && name == "Mapper`2" {
                sawMapperTypeRef = true
            }
            if ns == "System" && name == "Func`2" {
                sawFunc2TypeRef = true
            }
        }
        var sawInvokeMemberRef = false
        for memberRefHandle in mdReader.MemberReferences {
            let mr = mdReader.GetMemberReference(memberRefHandle)
            if mdReader.GetString(mr.Name) == "Invoke" &&
                mr.Parent.Kind == System.Reflection.Metadata.HandleKind.TypeSpecification {
                sawInvokeMemberRef = true
            }
        }
        Assert.True(sawMapperTypeRef)
        Assert.True(sawInvokeMemberRef)
        Assert.False(sawFunc2TypeRef)
    }

    @Fact
    func Round11_Finding1_MetadataFunctionPointerStructuralEquality_NormalizesMixedImportedAndMetadataChildren() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace FnPtrNorm5144 {\n" +
                "    public class Widget {}\n" +
                "    public class Other {}\n" +
                "}\n",
            assemblyName: "FnPtrNorm5144Lib"
        )
        using let mode = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let imageSet = resolver.ImageSet!!
        let mod_ = imageSet.FindModule("FnPtrNorm5144Lib")!!
        let widgetMeta = RequireType(mod_, "FnPtrNorm5144.Widget")
        let otherMeta = RequireType(mod_, "FnPtrNorm5144.Other")
        let callConvCdeclMeta = RequireCoreLibType(imageSet, "System.Runtime.CompilerServices.CallConvCdecl")
        let ctx = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, widgetMeta)

        let widgetImported = TypeSymbol.FromClrTypeWithoutNullability(
            ResolveReflFromAssembly(resolver, "FnPtrNorm5144Lib", "FnPtrNorm5144.Widget"),
            NullabilityFreeReason.TypeStructure
        )
        let callConvCdeclImported = TypeSymbol.FromClrTypeWithoutNullability(
            ResolveRefl(resolver, "System.Runtime.CompilerServices.CallConvCdecl"),
            NullabilityFreeReason.TypeStructure
        )

        let header = System
            .Reflection
            .Metadata
            .SignatureHeader(
                System.Reflection.Metadata.SignatureKind.Method,
                System.Reflection.Metadata.SignatureCallingConvention.Unmanaged,
                System.Reflection.Metadata.SignatureAttributes.None
            )
        let metaModReturn = ctx.GetModified(
            widgetMeta,
            ImmutableArray.Create(MetadataCustomModifier(callConvCdeclMeta, isRequired: false))
        )
        let importedModReturn = MetadataModifiedTypeSymbol(
            widgetImported,
            ImmutableArray.Create(MetadataCustomModifier(callConvCdeclImported, isRequired: false)),
            ownerImageSet: nil,
            isCompilationOwned: true
        )

        let metaFp = ctx.GetFunctionPointer(header, 1, metaModReturn, ImmutableArray.Create[TypeSymbol](widgetMeta))
        let importedChildFp = MetadataFunctionPointerTypeSymbol(
            header,
            1,
            importedModReturn,
            ImmutableArray.Create[TypeSymbol](widgetImported),
            ownerImageSet: nil,
            isCompilationOwned: true
        )
        let mismatchedFp = ctx.GetFunctionPointer(
            header,
            1,
            metaModReturn,
            ImmutableArray.Create[TypeSymbol](otherMeta)
        )

        Assert.True(MetadataAssignability.AreStructurallyEqual(imageSet, metaFp, importedChildFp, ctx))
        Assert.True(MetadataAssignability.AreStructurallyEqual(imageSet, importedChildFp, metaFp, ctx))
        Assert.False(MetadataAssignability.AreStructurallyEqual(imageSet, importedChildFp, mismatchedFp, ctx))
    }

    private func CollectBoundCalls(node BoundNode?, calls List[BoundCallExpression]) {
        if node == nil {
            return
        }
        switch node {
            case call is BoundCallExpression {
                calls.Add(call)
                for arg in call.Arguments {
                    CollectBoundCalls(arg, calls)
                }
            }
            case block is BoundBlockStatement {
                for stmt in block.Statements {
                    CollectBoundCalls(stmt, calls)
                }
            }
            case ret is BoundReturnStatement {
                CollectBoundCalls(ret.Expression, calls)
            }
            case bin is BoundBinaryExpression {
                CollectBoundCalls(bin.Left, calls)
                CollectBoundCalls(bin.Right, calls)
            }
            case conv is BoundConversionExpression {
                CollectBoundCalls(conv.Expression, calls)
            }
            default { }
        }
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private func BindProgram(source string, references ReferenceResolver, assemblyName string) BoundProgram {
        let tree = SyntaxTree.Parse(SourceText.From(source, "CallOp5144.gs"))
        let parseErrors = tree
            .Diagnostics
            .Where((d Diagnostic) -> d.IsError)
            .Select(
                (d Diagnostic) -> "${d.Location.StartLine + 1}:${d.Location.StartCharacter + 1} ${d.Id}: ${d.Message}"
            )
            .ToArray()
        Assert.True(parseErrors.Length == 0, string.Join("\n", parseErrors))
        using let compilation = Compilation(references, ownsReferences: false, tree){
            IsLibrary = true,
            AssemblyName = assemblyName
        }
        return compilation.GetBoundProgram(default(System.Threading.CancellationToken))
    }

    private func EmitDeterministicBytes(source string, references ReferenceResolver, assemblyName string) []uint8 {
        let tree = SyntaxTree.Parse(SourceText.From(source, "CallOpParity5144.gs"))
        using let compilation = Compilation(references, ownsReferences: false, tree){
            IsLibrary = true,
            AssemblyName = assemblyName,
            DebugInformation = DebugInformationOptions{Deterministic: true}
        }
        using let stream = MemoryStream()
        let result = compilation.Emit(
            peStream: stream,
            pdbStream: nil,
            refStream: nil,
            assemblyName: assemblyName,
            assemblyVersion: "1.0.0.0"
        )
        Assert.True(
            result.Success,
            string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}"))
        )
        return stream.ToArray()
    }

    private func ResolveRefl(resolver ReferenceResolver, fullName string) Type {
        let found = resolver.TryResolveType(fullName, requireExternalVisibility: false, out var resolved)
        Assert.True(found, "Failed to resolve reflection type $fullName")
        Assert.NotNull(resolved)
        return resolved
    }

    private func ResolveReflFromAssembly(resolver ReferenceResolver, assemblyName string, fullName string) Type {
        for asm in resolver.Assemblies {
            if string.Equals(asm.GetName().Name, assemblyName, StringComparison.OrdinalIgnoreCase) {
                let t = asm.GetType(fullName, throwOnError: false, ignoreCase: false)
                if t != nil {
                    return t
                }
            }
        }
        throw InvalidOperationException("Type '$fullName' not found in reflection assembly '$assemblyName'.")
    }

    private func RequireType(module MetadataModule, fullName string) MetadataTypeSymbol {
        for handle in module.Reader.TypeDefinitions {
            if string.Equals(module.GetFullName(handle), fullName, StringComparison.Ordinal) {
                return module.GetTypeSymbol(handle)
            }
        }
        throw InvalidOperationException("Type '$fullName' not found in module '${module.Identity.Name}'.")
    }

    private func RequireWellKnown(set ReferenceImageSet, fullName string) MetadataTypeSymbol {
        let key = set.WellKnown.TryGet(fullName) ?? set.TryResolveName(fullName)
        Assert.NotNull(key)
        let sym = set.GetTypeSymbol(key!!)
        Assert.NotNull(sym)
        return sym!!
    }

    private func RequireCoreLibType(set ReferenceImageSet, fullName string) MetadataTypeSymbol {
        for mod_ in set.Modules {
            if mod_.IsCoreLibrary {
                for handle in mod_.Reader.TypeDefinitions {
                    if string.Equals(mod_.GetFullName(handle), fullName, StringComparison.Ordinal) {
                        return mod_.GetTypeSymbol(handle)
                    }
                }
            }
        }
        throw InvalidOperationException("Core library type '$fullName' not found in ReferenceImageSet.")
    }

    private func ScanFileForClrType(filePath string, offenders List[string]) {
        let lines = File.ReadAllLines(filePath)
        let relative = Path.GetRelativePath(TestSource.Root, filePath)
        let rx = Regex("(\\.ClrType\\b|\\bClrType\\s*:)")
        for var i = 0; i < lines.Length; i++ {
            let stripped = StripLineCommentAndStrings(lines[i])
            if rx.IsMatch(stripped) {
                offenders.Add("$relative:${i + 1}: ${lines[i].Trim()}")
            }
        }
    }

    private func StripLineCommentAndStrings(line string) string {
        let sb = StringBuilder(line.Length)
        var inString = false
        var escaped = false
        for var i = 0; i < line.Length; i++ {
            let ch = line[i]
            if inString {
                if escaped {
                    escaped = false
                } else if ch == '\\' {
                    escaped = true
                } else if ch == '"' {
                    inString = false
                }
                continue
            }
            if ch == '/' && i + 1 < line.Length && line[i + 1] == '/' {
                break
            }
            if ch == '"' {
                inString = true
                continue
            }
            sb.Append(ch)
        }
        return sb.ToString()
    }
}
