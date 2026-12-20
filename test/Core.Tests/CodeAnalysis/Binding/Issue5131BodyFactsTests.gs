// <copyright file="Issue5131BodyFactsTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Lowering.Iterators
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.Linq
import Xunit

/// Issue #5131 — per-body facts are computed once per body object in a single
/// fused pass, purity predicates funnel through `SideEffectAnalyzer.IsPure`,
/// read-only collectors walk via `BoundTreeWalker`, and bind/analysis/emit share
/// one lowering per function literal body object.
class Issue5131BodyFactsTests {
    @Fact
    func ClonedConstructions_PreserveRequiredMemberEvidence() {
        let member = typeof(string).GetProperty("Length")!!
        let assignments = ImmutableArray.Create[System.Reflection.MemberInfo](member)
        let type = StructSymbol(
            "Imported",
            ImmutableArray[FieldSymbol].Empty,
            Accessibility.Public,
            declaration: nil,
            packageName: "",
            isData: false,
            isInline: false,
            isClass: false
        )
        let literal = BoundStructLiteralExpression(nil, type, ImmutableArray[BoundFieldInitializer].Empty)
        RequiredMembersMetadata.RecordAssignments(literal, assignments)
        let clonedLiteral = cast[BoundStructLiteralExpression](BoundTreeRewriter.Clone(literal))
        Assert.NotSame(literal, clonedLiteral)
        Assert.Same(member, Assert.Single(RequiredMembersMetadata.LiteralAssignments(clonedLiteral, nil)))

        let zero = BoundDefaultExpression(nil, TypeSymbol.Int32){RequiredMemberConstructionType = typeof(int32)}
        RequiredMembersMetadata.RecordAssignments(zero, assignments)
        let clonedZero = cast[BoundDefaultExpression](BoundTreeRewriter.Clone(zero))
        Assert.NotSame(zero, clonedZero)
        Assert.Same(typeof(int32), clonedZero.RequiredMemberConstructionType)
        Assert.Same(member, Assert.Single(clonedZero.RequiredMemberAssignments))
    }

    @Fact
    func ClonedClrConstructor_PreservesEscapeAndRequiredMemberEvidence() {
        let constructor = typeof(System.Text.StringBuilder).GetConstructor(Type.EmptyTypes)!!
        let member = typeof(string).GetProperty("Length")!!
        let arguments = ImmutableArray[BoundExpression].Empty
        let original = BoundClrConstructorCallExpression(
            nil,
            typeof(System.Text.StringBuilder),
            constructor,
            arguments,
            TypeSymbol.Int32,
            default(ImmutableArray[RefKind]),
            true
        ){
            ConstructorGroup = ImmutableArray.Create[object](constructor),
            RequiredMemberAssignments = ImmutableArray.Create[System.Reflection.MemberInfo](member)
        }
        let rewritten = original.WithArguments(arguments)
        let typed = original.WithArgumentsAndType(arguments, TypeSymbol.String)
        for copy in[]BoundClrConstructorCallExpression{rewritten, typed} {
            Assert.True(copy.FunctionLocalEscape)
            Assert.Same(constructor, Assert.Single(copy.ConstructorGroup))
            Assert.Same(member, Assert.Single(copy.RequiredMemberAssignments))
        }
        Assert.Same(TypeSymbol.Int32, rewritten.Type)
        Assert.Same(TypeSymbol.String, typed.Type)
    }

    @Fact
    func FunctionLiteral_IsLoweredOnceAcrossCheckAllPathsReturnAndFlowAnalyses() {
        // CheckAllPathsReturn, definite assignment, and ref-struct liveness each
        // need the lowered literal body. Each literal is lowered once and reused
        // by the remaining two consumers.
        let (diagnostics, counters) = Bind(`
func Main() int32 {
    let add = func(a int32, b int32) int32 { return a + b }
    let twice = func(x int32) int32 { return add(x, x) }
    return twice(2)
}
`)
        Assert.Empty(diagnostics)
        Assert.Equal(2L, counters.LambdaLowerings)
        Assert.Equal(4L, counters.LambdaLoweringReuses)
    }

    @Fact
    func NestedFunctionLiteral_IsLoweredOncePerLiteral() {
        let (diagnostics, counters) = Bind(`
func Main() int32 {
    let outer = func(x int32) int32 {
        let inner = func(y int32) int32 { return y + 1 }
        return inner(x)
    }
    return outer(1)
}
`)
        Assert.Empty(diagnostics)
        Assert.Equal(2L, counters.LambdaLowerings)
        Assert.Equal(4L, counters.LambdaLoweringReuses)
    }

    @Fact
    func FunctionLiteral_UseBeforeAssignmentIsStillReported() {
        // The shared lowering feeds definite assignment, so a use of a captured
        // local that is not yet assigned inside the literal is still reported.
        let (diagnostics, counters) = Bind(`
func Main() int32 {
    var c chan[int32]
    let f = func() int32 { return <-c }
    c = chan[int32](1)
    c <- 1
    return f()
}
`)
        Assert.True(counters.LambdaLowerings > 0)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0522")
    }

    @Fact
    func IteratorBody_YieldFactIsWalkedOncePerBodyObject() {
        let (diagnostics, counters) = Bind(`
func Count(n int32) sequence[int32] {
    for var i = 0; i < n; i++ {
        yield i
    }
}
func Main() int32 {
    var total = 0
    for x in Count(3) { total += x }
    return total
}
`)
        Assert.Empty(diagnostics)
        Assert.True(counters.YieldReuses > 0)
        Assert.True(counters.YieldWalks > 0)
    }

    @Fact
    func BodyFacts_SinglePassMemoizesAllFusedFacts() {
        let label = BoundLabel("L0")
        let body = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](BoundLabelStatement(nil, label), BoundGotoStatement(nil, label))
        )
        using let measurements = CompilationMeasurements.Start("issue5131-fused")
        Assert.False(BodyFacts.ContainsYield(body))
        Assert.False(BodyFacts.ContainsAwait(body))
        Assert.False(BodyFacts.ContainsAwaitOrAwaitForRange(body))
        Assert.False(BodyFacts.ContainsFixed(body))
        Assert.True(BodyFacts.ContainsLabel(body))
        Assert.True(BodyFacts.ContainsGotoOrLabel(body))
        Assert.False(BodyFacts.ContainsYieldInBlockExpression(body))
        Assert.False(BodyFacts.ContainsControlFlowInBlockExpression(body))
        Assert.False(BodyFacts.HasAnonymousObject(body))
        Assert.False(BodyFacts.HasNestedFunctionLiteral(body))

        Assert.Equal(1L, measurements.GetCounter("bodyfacts.walks"))
        Assert.Equal(9L, measurements.GetCounter("bodyfacts.reuses"))
    }

    @Fact
    func BodyFacts_NestedLambdaOpacityAndWholeTreeAnonymousObject() {
        let innerLabel = BoundLabel("inner_L0")
        let anonType = StructSymbol(
            "<>f__AnonymousType0",
            ImmutableArray[FieldSymbol].Empty,
            Accessibility.Public,
            declaration: nil,
            packageName: "",
            isData: true,
            isInline: false,
            isClass: false
        )
        anonType.IsAnonymousLiteral = true
        let pinnedLocal = LocalVariableSymbol("pin", isReadOnly: true, TypeSymbol.Int32)
        let ptrLocal = LocalVariableSymbol("ptr", isReadOnly: true, PointerTypeSymbol.Get(TypeSymbol.Int32))
        let innerBody = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundYieldStatement(nil, BoundLiteralExpression(nil, 1)),
                BoundExpressionStatement(
                    nil,
                    BoundAwaitExpression(nil, BoundLiteralExpression(nil, 2), TypeSymbol.Int32)
                ),
                BoundFixedStatement(
                    nil,
                    FixedPinKind.Array,
                    pinnedLocal,
                    ptrLocal,
                    BoundLiteralExpression(nil, 0),
                    BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty)
                ),
                BoundLabelStatement(nil, innerLabel),
                BoundGotoStatement(nil, innerLabel),
                BoundExpressionStatement(
                    nil,
                    BoundStructLiteralExpression(nil, anonType, ImmutableArray[BoundFieldInitializer].Empty)
                )
            )
        )
        let innerFn = FunctionSymbol(
            "<>lambda_inner",
            ImmutableArray[ParameterSymbol].Empty,
            TypeSymbol.Void,
            declaration: nil
        )
        let innerFnType = FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, TypeSymbol.Void)
        let literal = BoundFunctionLiteralExpression(
            nil,
            innerFn,
            innerFnType,
            innerBody,
            ImmutableArray[VariableSymbol].Empty
        )
        let outerBody = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](BoundExpressionStatement(nil, literal))
        )

        // Own-scope facts on outer must treat the nested lambda body as opaque.
        Assert.False(BodyFacts.ContainsYield(outerBody))
        Assert.False(BodyFacts.ContainsAwait(outerBody))
        Assert.False(BodyFacts.ContainsFixed(outerBody))
        Assert.False(BodyFacts.ContainsLabel(outerBody))
        Assert.False(BodyFacts.ContainsGotoOrLabel(outerBody))
        Assert.False(BodyFacts.HasAnonymousObject(outerBody, includeNestedFunctions: false))
        Assert.True(BodyFacts.HasNestedFunctionLiteral(outerBody))
        Assert.True(BodyFacts.HasAnonymousObject(outerBody, includeNestedFunctions: true))

        // Inner body itself reports all own-scope facts.
        Assert.True(BodyFacts.ContainsYield(innerBody))
        Assert.True(BodyFacts.ContainsAwait(innerBody))
        Assert.True(BodyFacts.ContainsFixed(innerBody))
        Assert.True(BodyFacts.ContainsLabel(innerBody))
        Assert.True(BodyFacts.ContainsGotoOrLabel(innerBody))
        Assert.True(BodyFacts.HasAnonymousObject(innerBody, includeNestedFunctions: false))
        Assert.False(BodyFacts.HasNestedFunctionLiteral(innerBody))
    }

    @Fact
    func BodyFacts_PreserveContainsYieldInteractsCleanlyWithFusedBitmask() {
        let sourceWithYield = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](BoundYieldStatement(nil, BoundLiteralExpression(nil, 42)))
        )
        let pinnedLocal = LocalVariableSymbol("pin", isReadOnly: true, TypeSymbol.Int32)
        let ptrLocal = LocalVariableSymbol("ptr", isReadOnly: true, PointerTypeSymbol.Get(TypeSymbol.Int32))

        // Case 1: PreserveContainsYield called BEFORE any query on target.
        let targetBefore = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundFixedStatement(
                    nil,
                    FixedPinKind.Array,
                    pinnedLocal,
                    ptrLocal,
                    BoundLiteralExpression(nil, 0),
                    BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty)
                )
            )
        )
        BodyFacts.PreserveContainsYield(sourceWithYield, targetBefore)
        Assert.True(BodyFacts.ContainsYield(targetBefore))
        Assert.True(BodyFacts.ContainsFixed(targetBefore))
        Assert.True(BodyFacts.ContainsYield(targetBefore))
        Assert.True((BodyFacts.GetFlags(targetBefore) & BodyFactFlags.ContainsYieldInOwnScope) != BodyFactFlags.None)
        Assert.False(BodyFacts.ContainsAwait(targetBefore))

        // Case 2: target queried BEFORE PreserveContainsYield is called.
        let targetAfter = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](BoundLabelStatement(nil, BoundLabel("L1")))
        )
        Assert.False(BodyFacts.ContainsYield(targetAfter))
        Assert.True(BodyFacts.ContainsLabel(targetAfter))
        BodyFacts.PreserveContainsYield(sourceWithYield, targetAfter)
        Assert.True(BodyFacts.ContainsYield(targetAfter))
        Assert.True((BodyFacts.GetFlags(targetAfter) & BodyFactFlags.ContainsYieldInOwnScope) != BodyFactFlags.None)
        Assert.True(BodyFacts.ContainsLabel(targetAfter))
    }

    @Fact
    func SideEffectAnalyzer_UnifiedPurityModesMatchDistinguishingEdgeCases() {
        let literal = BoundLiteralExpression(nil, 7)
        let defaultExpr = BoundDefaultExpression(nil, TypeSymbol.Int32)
        let readonlyLocal = BoundVariableExpression(nil, LocalVariableSymbol("r", isReadOnly: true, TypeSymbol.Int32))
        let mutableLocal = BoundVariableExpression(nil, LocalVariableSymbol("m", isReadOnly: false, TypeSymbol.Int32))
        let refLocal = BoundVariableExpression(
            nil,
            LocalVariableSymbol("rf", isReadOnly: true, TypeSymbol.Int32){RefKind = RefKind.Ref}
        )
        let valueParam = BoundVariableExpression(nil, ParameterSymbol("p", TypeSymbol.Int32))
        let refParam = BoundVariableExpression(nil, ParameterSymbol("rp", TypeSymbol.Int32, refKind: RefKind.Ref))
        let globalVar = BoundVariableExpression(nil, GlobalVariableSymbol("g", isReadOnly: true, TypeSymbol.Int32))
        let unaryOp = BoundUnaryOperator.Bind(SyntaxKind.MinusToken, TypeSymbol.Int32)!!
        let compoundPure = BoundUnaryExpression(nil, unaryOp, readonlyLocal)
        let impureAssign = BoundAssignmentExpression(nil, mutableLocal.Variable, literal)

        // null expression: only NoObservableSideEffect treats absent optional operands as pure.
        Assert.True(SideEffectAnalyzer.IsPure(nil, ExpressionPurityMode.NoObservableSideEffect))
        Assert.False(SideEffectAnalyzer.HasObservableSideEffect(nil))
        Assert.False(SideEffectAnalyzer.IsPure(nil, ExpressionPurityMode.StableLocalRead))
        Assert.False(SideEffectAnalyzer.IsPure(nil, ExpressionPurityMode.TriviallyRepeatable))
        Assert.False(SideEffectAnalyzer.IsPure(nil, ExpressionPurityMode.HandlerCaptureLeaf))

        // Literal: pure for all except StableLocalRead.
        Assert.True(SideEffectAnalyzer.IsPure(literal, ExpressionPurityMode.NoObservableSideEffect))
        Assert.False(SideEffectAnalyzer.IsPure(literal, ExpressionPurityMode.StableLocalRead))
        Assert.True(SideEffectAnalyzer.IsPure(literal, ExpressionPurityMode.TriviallyRepeatable))
        Assert.True(SideEffectAnalyzer.IsPure(literal, ExpressionPurityMode.HandlerCaptureLeaf))

        // Default: pure for NoObservableSideEffect and TriviallyRepeatable only.
        Assert.True(SideEffectAnalyzer.IsPure(defaultExpr, ExpressionPurityMode.NoObservableSideEffect))
        Assert.False(SideEffectAnalyzer.IsPure(defaultExpr, ExpressionPurityMode.StableLocalRead))
        Assert.True(SideEffectAnalyzer.IsPure(defaultExpr, ExpressionPurityMode.TriviallyRepeatable))
        Assert.False(SideEffectAnalyzer.IsPure(defaultExpr, ExpressionPurityMode.HandlerCaptureLeaf))

        // Readonly non-ref local: pure for all four modes.
        Assert.True(SideEffectAnalyzer.IsPure(readonlyLocal, ExpressionPurityMode.NoObservableSideEffect))
        Assert.True(SideEffectAnalyzer.IsPure(readonlyLocal, ExpressionPurityMode.StableLocalRead))
        Assert.True(SideEffectAnalyzer.IsPure(readonlyLocal, ExpressionPurityMode.TriviallyRepeatable))
        Assert.True(SideEffectAnalyzer.IsPure(readonlyLocal, ExpressionPurityMode.HandlerCaptureLeaf))

        // Mutable non-ref local: rejected only by StableLocalRead.
        Assert.True(SideEffectAnalyzer.IsPure(mutableLocal, ExpressionPurityMode.NoObservableSideEffect))
        Assert.False(SideEffectAnalyzer.IsPure(mutableLocal, ExpressionPurityMode.StableLocalRead))
        Assert.True(SideEffectAnalyzer.IsPure(mutableLocal, ExpressionPurityMode.TriviallyRepeatable))
        Assert.True(SideEffectAnalyzer.IsPure(mutableLocal, ExpressionPurityMode.HandlerCaptureLeaf))

        // Readonly ref-kind local and ref parameter: rejected by StableLocalRead and TriviallyRepeatable.
        Assert.True(SideEffectAnalyzer.IsPure(refLocal, ExpressionPurityMode.NoObservableSideEffect))
        Assert.False(SideEffectAnalyzer.IsPure(refLocal, ExpressionPurityMode.StableLocalRead))
        Assert.False(SideEffectAnalyzer.IsPure(refLocal, ExpressionPurityMode.TriviallyRepeatable))
        Assert.True(SideEffectAnalyzer.IsPure(refLocal, ExpressionPurityMode.HandlerCaptureLeaf))

        // Plain value parameter is a readonly non-ref LocalVariableSymbol; global is not.
        Assert.True(SideEffectAnalyzer.IsPure(valueParam, ExpressionPurityMode.StableLocalRead))
        Assert.True(SideEffectAnalyzer.IsPure(valueParam, ExpressionPurityMode.TriviallyRepeatable))
        Assert.False(SideEffectAnalyzer.IsPure(refParam, ExpressionPurityMode.StableLocalRead))
        Assert.False(SideEffectAnalyzer.IsPure(refParam, ExpressionPurityMode.TriviallyRepeatable))
        Assert.True(SideEffectAnalyzer.IsPure(refParam, ExpressionPurityMode.HandlerCaptureLeaf))
        Assert.False(SideEffectAnalyzer.IsPure(globalVar, ExpressionPurityMode.StableLocalRead))
        Assert.True(SideEffectAnalyzer.IsPure(globalVar, ExpressionPurityMode.TriviallyRepeatable))
        Assert.True(SideEffectAnalyzer.IsPure(globalVar, ExpressionPurityMode.HandlerCaptureLeaf))

        // Compound pure expression: allowed only by NoObservableSideEffect.
        Assert.True(SideEffectAnalyzer.IsPure(compoundPure, ExpressionPurityMode.NoObservableSideEffect))
        Assert.False(SideEffectAnalyzer.HasObservableSideEffect(compoundPure))
        Assert.False(SideEffectAnalyzer.IsPure(compoundPure, ExpressionPurityMode.StableLocalRead))
        Assert.False(SideEffectAnalyzer.IsPure(compoundPure, ExpressionPurityMode.TriviallyRepeatable))
        Assert.False(SideEffectAnalyzer.IsPure(compoundPure, ExpressionPurityMode.HandlerCaptureLeaf))

        // Impure assignment: rejected by all four modes.
        Assert.False(SideEffectAnalyzer.IsPure(impureAssign, ExpressionPurityMode.NoObservableSideEffect))
        Assert.True(SideEffectAnalyzer.HasObservableSideEffect(impureAssign))
        Assert.False(SideEffectAnalyzer.IsPure(impureAssign, ExpressionPurityMode.StableLocalRead))
        Assert.False(SideEffectAnalyzer.IsPure(impureAssign, ExpressionPurityMode.TriviallyRepeatable))
        Assert.False(SideEffectAnalyzer.IsPure(impureAssign, ExpressionPurityMode.HandlerCaptureLeaf))
    }

    @Fact
    func BoundTreeWalkerCollectors_PreserveNestedIteratorAndAsyncCaptureBehavior() {
        // 1. NestedIteratorCollector (converted to BoundTreeWalker + HasNestedFunctionLiteral gate)
        // must still discover an iterator lambda inside a non-iterator outer function.
        let program = BindProgram(`
func MakeSequence(start int32) () -> sequence[int32] {
    return func() sequence[int32] {
        yield start
        yield start + 1
    }
}
func Main() int32 {
    var total = 0
    for v in MakeSequence(10)() { total += v }
    return total
}
`)
        Assert.Empty(program.Diagnostics)
        let rewrite = IteratorRewriter.Rewrite(program)
        Assert.Single(rewrite.Plans)

        // 2. AsyncCaptureWalker (ReferenceCollector + LambdaCaptureCollector converted to BoundTreeWalker)
        // must hoist locals captured solely by a nested lambda while excluding fixed pointers and lambda-owned locals.
        let outerCaptured = LocalVariableSymbol("outerCaptured", isReadOnly: false, TypeSymbol.Int32)
        let lambdaOwned = LocalVariableSymbol("lambdaOwned", isReadOnly: false, TypeSymbol.Int32)
        let fixedPin = LocalVariableSymbol("fixedPin", isReadOnly: true, TypeSymbol.Int32)
        let fixedPtr = LocalVariableSymbol("fixedPtr", isReadOnly: true, PointerTypeSymbol.Get(TypeSymbol.Int32))
        let lambdaBody = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundVariableDeclaration(nil, lambdaOwned, BoundLiteralExpression(nil, 1)),
                BoundExpressionStatement(nil, BoundVariableExpression(nil, outerCaptured))
            )
        )
        let lambdaFn = FunctionSymbol("<>async_lambda", ImmutableArray[ParameterSymbol].Empty, TypeSymbol.Void, nil)
        let lambdaExpr = BoundFunctionLiteralExpression(
            nil,
            lambdaFn,
            FunctionTypeSymbol.Get(ImmutableArray[TypeSymbol].Empty, TypeSymbol.Void),
            lambdaBody,
            ImmutableArray.Create[VariableSymbol](outerCaptured)
        )
        let asyncBody = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundFixedStatement(
                    nil,
                    FixedPinKind.Array,
                    fixedPin,
                    fixedPtr,
                    BoundLiteralExpression(nil, 0),
                    BoundBlockStatement(
                        nil,
                        ImmutableArray.Create[BoundStatement](
                            BoundExpressionStatement(nil, BoundVariableExpression(nil, fixedPtr))
                        )
                    )
                ),
                BoundExpressionStatement(nil, lambdaExpr)
            )
        )
        let hoist = AsyncCaptureWalker.Analyze(asyncBody, ImmutableArray[ParameterSymbol].Empty)
        Assert.Contains(outerCaptured, hoist.Locals)
        Assert.DoesNotContain(lambdaOwned, hoist.Locals)
        Assert.DoesNotContain(fixedPtr, hoist.Locals)
    }

    private data struct Counters(LambdaLowerings int64, LambdaLoweringReuses int64, YieldWalks int64, YieldReuses int64)

    shared {
        private func BindProgram(source string) BoundProgram {
            let tree = SyntaxTree.Parse(SourceText.From(source))
            Assert.Empty(tree.Diagnostics)
            let globalScope = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
            Assert.Empty(globalScope.Diagnostics)
            return Binder.BindProgram(globalScope)
        }

        private func Bind(source string)(Diagnostics ImmutableArray[Diagnostic], Counters Counters) {
            using let measurements = CompilationMeasurements.Start("issue5131")
            let program = BindProgram(source)
            return (
                program.Diagnostics.ToImmutableArray(),
                Counters(
                    measurements.GetCounter("bodyfacts.lambda-lowerings"),
                    measurements.GetCounter("bodyfacts.lambda-lowering-reuses"),
                    measurements.GetCounter("bodyfacts.yield-walks"),
                    measurements.GetCounter("bodyfacts.yield-reuses")
                )
            )
        }
    }
}
