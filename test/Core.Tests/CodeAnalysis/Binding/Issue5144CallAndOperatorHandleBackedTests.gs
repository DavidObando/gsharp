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
        Assert.True(CallBindingHandleQueries.IsAssignableToExceptionType(customEx, realException, resolver))
        Assert.False(CallBindingHandleQueries.IsAssignableToExceptionType(widgetA, realException, resolver))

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
    // Helpers
    // -------------------------------------------------------------------------

    private func EmitDeterministicBytes(source string, references ReferenceResolver, assemblyName string)[]uint8 {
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
