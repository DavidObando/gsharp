// <copyright file="MethodBodyEmitter.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Lowering.Iterators
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import GSharp.Core.CodeAnalysis
import System.Collections

/// PR-E-11: promoted from the formerly nested `BodyEmitter` class on
/// (cref:ReflectionMetadataEmitter). Owns per-method IL emission —
/// every statement, expression, pattern, operator, member access, call,
/// conversion, closure body, and async/iterator helper that runs while a
/// method body is being built. Constructor-injected with the per-method
/// slot dictionaries (allocated by (cref:SlotPlanner)) and a back-
/// reference to the root emitter for cross-method services (token cache,
/// well-known references, closure and state-machine orchestrators).
/// @remarks Internally subdivided into nested partials (`MethodBodyEmitter.Statements.cs`,
/// `.Expressions.cs`, `.Patterns.cs`, `.Operators.cs`,
/// `.MemberAccess.cs`, `.Calls.cs`, `.Conversions.cs`,
/// `.Closures.cs`, `.Async.cs`) so no single file is more than
/// ~1500 LoC. Behaviour-preserving — IL is byte-identical with the
/// pre-PR-E-11 baseline (see `RefactoringBaselineTests`).
internal partial class MethodBodyEmitter {
    internal prop SuppressNativeProtocolValidation bool {
        get;
        set;
    }
    private let coordinator ReflectionMetadataEmitter?
    private prop outer ReflectionMetadataEmitter -> Invariant.Required(
        this.coordinator,
        "an isolated method body cannot access metadata or generic remaps"
    )
    private let recordLocalSequencePoint((int32, SyntaxNode?) -> void)?
    private let il InstructionEncoder
    private let locals Dictionary[VariableSymbol, int32]
    private let parameters Dictionary[ParameterSymbol, int32]
    private let labels Dictionary[BoundLabel, LabelHandle]
    private let structLiteralSlots Dictionary[BoundStructLiteralExpression, int32]
    private let defaultExpressionSlots Dictionary[BoundDefaultExpression, int32]
    private let mapIndexSlots Dictionary[BoundIndexExpression, int32]
    private let patternSwitchSlots Dictionary[BoundPatternSwitchStatement, int32]
    private let typePatternScratchSlots Dictionary[BoundTypePattern, int32]
    private let switchExpressionSlots Dictionary[BoundSwitchExpression, (Result int32, Discriminant int32)]
    private let channelOpSlots Dictionary[BoundNode, (VT int32, TA int32, Result int32, Spare int32)]
    private let receiverSpillSlots Dictionary[BoundExpression, int32]
    private let stackAllocResultSlots Dictionary[BoundStackAllocExpression, int32]
    private let materializedStackAllocs HashSet[BoundStackAllocExpression] = HashSet[BoundStackAllocExpression]()

    // Issue #2283: a `<-ch` channel-receive expression emits its own inline
    // try/catch (see EmitChannelReceiveCore) to translate a closed-channel
    // exception into `default(T)`. ECMA-335 III.3.47 requires a protected
    // block to be entered with an empty evaluation stack. When the receive is
    // the WHOLE statement (or the direct initializer/RHS of one), the stack is
    // already empty at that point and this is safe. But when it is a
    // sub-expression — an operand of `+`, a call argument, embedded in a
    // larger expression — earlier operands are already sitting on the stack
    // when the receive's try/catch begins, producing invalid IL
    // (ilverify TryNonEmptyStack / StackUnderflow, and an
    // InvalidProgramException at run time). Track which receive nodes have
    // already had their try/catch materialised so every occurrence — root or
    // not — runs exactly once, at the start of its containing statement.
    // Issue #1688: tracks which planned receiverSpillSlots entries have
    // already been evaluated-and-cached during this method's emission. A
    // compound member assignment (`getObj().F += x` / `getObj().P += x`)
    // reuses the SAME receiver BoundExpression instance for both the read
    // (embedded in the compound RHS) and the write (the assignment's own
    // target) — see TryEmitCachedReceiver. The first encounter evaluates the
    // receiver and stores it; every later encounter of the identical node
    // instance loads the cached value/address instead of re-running the
    // (potentially side-effecting) receiver expression.
    private let spilledCompoundReceivers HashSet[BoundExpression] = HashSet[BoundExpression]()

    private let nullableCoalesceSpillSlots Dictionary[BoundBinaryExpression, int32]
    private let indexAssignmentValueSlots Dictionary[BoundExpression, int32]
    private let liftedBinarySlots Dictionary[BoundExpression, LiftedBinarySlots]
    private let structThisParameter ParameterSymbol?
    private let asyncFieldMap AsyncStateMachineFieldMap?
    private let asyncPlan AsyncStateMachinePlan?
    private let iteratorEmitCtx StateMachineEmitter.IteratorEmitContext?
    private let constValues Dictionary[VariableSymbol, object]?
    private let hasFixedReturns bool
    private let fixedReturnSlot int32
    private var fixedReturnLabel LabelHandle?
    private let isRuntimeAsync bool
    private let runtimeAsyncAwaitSlots Dictionary[BoundAwaitExpression, (AwaitableSlot int32, AwaiterSlot int32)]?
    private let runtimeAsyncStructThisCopySlot int32
    private let runtimeAsyncStructThisType StructSymbol?

    // Issue #503 follow-up: when this MethodBodyEmitter is emitting the Invoke
    // method of a synthesized closure class, captures of the *enclosing*
    // closure are loaded/stored through `this`'s display-class fields
    // instead of looking for a local slot or parameter index. Null when
    // the current method isn't a closure Invoke.
    private let enclosingClosure ClosureEmitter.ClosureInfo?

    // 6.2 SilentEmitFailure invariant: track the most recently dispatched
    // BoundNode so that any exception thrown from deep in the emit pipeline
    // can be re-anchored at the offending source construct. Updated at the
    // top of EmitStatement and EmitExpression (the two dispatch chokepoints).
    private var currentNode BoundNode?

    /// Gets the (cref:SyntaxNode) of the most recently dispatched
    /// (cref:BoundNode), suitable for anchoring emit-failure diagnostics.
    internal prop CurrentAnchor SyntaxNode? -> this.currentNode?.Syntax

    // Stack of currently-active protected regions; each entry holds the set of
    // bound labels defined lexically within that region (including nested
    // protected sub-regions). Used to translate goto/conditional-goto whose
    // target lies outside the innermost region into the CLR-required `leave`.
    private let protectedRegionStack Stack[HashSet[BoundLabel]] = Stack[HashSet[BoundLabel]]()

    // Phase 4 (ADR-0027 §7.7a) Portable PDB sequence-point capture. Always
    // allocated (cheap) so EmitStatement can append without a null check;
    // the outer harvests this list via SequencePoints after EmitBlock and
    // hands it to PortablePdbEmitter only when PDB emit is enabled. Empty
    // for synthesized methods that go through other emit paths.
    private let sequencePoints List[SequencePoint] = List[SequencePoint]()

    private var lastSequencePointIlOffset int32 = -1

    // ADR-0174 P3-8: async stepping information for a MoveNext body — the
    // yield/resume IL offsets of the hidden await markers keyed by state, and
    // the outermost catch handler (the builder's SetException route).
    private let awaitYieldOffsets SortedDictionary[int32, int32] = SortedDictionary[int32, int32]()

    private let awaitResumeOffsets SortedDictionary[int32, int32] = SortedDictionary[int32, int32]()
    private var tryDepth int32
    private var outermostCatchHandlerOffset int32 = -1

    // Tracks whether the current linear IL position is closed by ret, throw,
    // or an unconditional branch. A label or ordinary instruction reopens it.
    private var currentPositionEndsInTerminator bool

    init(
        outer ReflectionMetadataEmitter?,
        il InstructionEncoder,
        locals Dictionary[VariableSymbol, int32],
        parameters Dictionary[ParameterSymbol, int32],
        labels Dictionary[BoundLabel, LabelHandle],
        structLiteralSlots Dictionary[BoundStructLiteralExpression, int32],
        defaultExpressionSlots Dictionary[BoundDefaultExpression, int32],
        mapIndexSlots Dictionary[BoundIndexExpression, int32],
        patternSwitchSlots Dictionary[BoundPatternSwitchStatement, int32],
        typePatternScratchSlots Dictionary[BoundTypePattern, int32],
        switchExpressionSlots Dictionary[BoundSwitchExpression, (Result int32, Discriminant int32)],
        channelOpSlots Dictionary[BoundNode, (VT int32, TA int32, Result int32, Spare int32)],
        receiverSpillSlots Dictionary[BoundExpression, int32],
        indexAssignmentValueSlots Dictionary[BoundExpression, int32],
        liftedBinarySlots Dictionary[BoundExpression, LiftedBinarySlots]? = nil,
        nullableCoalesceSpillSlots Dictionary[BoundBinaryExpression, int32]? = nil,
        structThisParameter ParameterSymbol? = nil,
        asyncFieldMap AsyncStateMachineFieldMap? = nil,
        asyncPlan AsyncStateMachinePlan? = nil,
        iteratorEmitCtx StateMachineEmitter.IteratorEmitContext? = nil,
        constValues Dictionary[VariableSymbol, object]? = nil,
        enclosingClosure ClosureEmitter.ClosureInfo? = nil,
        stackAllocResultSlots Dictionary[BoundStackAllocExpression, int32]? = nil,
        hasFixedReturns bool = false,
        fixedReturnSlot int32 = -1,
        recordLocalSequencePoint((int32, SyntaxNode?) -> void)? = nil,
        isRuntimeAsync bool = false,
        runtimeAsyncAwaitSlots Dictionary[BoundAwaitExpression, (AwaitableSlot int32, AwaiterSlot int32)]? = nil,
        runtimeAsyncStructThisCopySlot int32 = -1,
        runtimeAsyncStructThisType StructSymbol? = nil
    ) {
        this.coordinator = outer
        this.recordLocalSequencePoint = recordLocalSequencePoint
        this.il = il
        this.locals = locals
        this.parameters = parameters
        this.labels = labels
        this.structLiteralSlots = structLiteralSlots
        this.defaultExpressionSlots = defaultExpressionSlots
        this.mapIndexSlots = mapIndexSlots
        this.patternSwitchSlots = patternSwitchSlots
        this.typePatternScratchSlots = typePatternScratchSlots
        this.switchExpressionSlots = switchExpressionSlots
        this.channelOpSlots = channelOpSlots
        this.receiverSpillSlots = receiverSpillSlots
        this.indexAssignmentValueSlots = indexAssignmentValueSlots
        this.liftedBinarySlots = liftedBinarySlots ?? Dictionary[BoundExpression, LiftedBinarySlots]()
        this.nullableCoalesceSpillSlots = nullableCoalesceSpillSlots ?? Dictionary[BoundBinaryExpression, int32]()
        this.structThisParameter = structThisParameter
        this.asyncFieldMap = asyncFieldMap
        this.asyncPlan = asyncPlan
        this.iteratorEmitCtx = iteratorEmitCtx
        this.constValues = constValues
        this.enclosingClosure = enclosingClosure
        this.stackAllocResultSlots = stackAllocResultSlots ?? Dictionary[BoundStackAllocExpression, int32]()
        this.hasFixedReturns = hasFixedReturns
        this.fixedReturnSlot = fixedReturnSlot
        this.isRuntimeAsync = isRuntimeAsync
        this.runtimeAsyncAwaitSlots = runtimeAsyncAwaitSlots
        this.runtimeAsyncStructThisCopySlot = runtimeAsyncStructThisCopySlot
        this.runtimeAsyncStructThisType = runtimeAsyncStructThisType
    }

    private func ResolveCurrentStateMachineFieldToken(field FieldSymbol) EntityHandle {
        let stateMachine StructSymbol? = this.asyncFieldMap?.StructType ?? this.iteratorEmitCtx?.SmClass
        if stateMachine == nil {
            throw InvalidOperationException("Hoisted field '${field.Name}' was loaded outside a state machine.")
        }
        // Generic state machines require a MemberRef parented at their
        // self-instantiated TypeSpec; a raw FieldDef changes the byref identity.
        return this.outer.userTokens.ResolveFieldToken(stateMachine, field)
    }

    prop SequencePoints IReadOnlyList[SequencePoint] -> this.sequencePoints

    /// Gets the async stepping information gathered while emitting this body
    /// (ADR-0174 P3-8), or `null` when the body contains no await marker
    /// — i.e. it is not a state machine's `MoveNext`.
    prop AsyncStepping AsyncMethodSteppingInfo? {
        get {
            if this.awaitYieldOffsets.Count == 0 {
                return nil
            }
            let awaits = ImmutableArray.CreateBuilder[(Yield int32, Resume int32)](this.awaitYieldOffsets.Count)
            for (state, yieldOffset) in this.awaitYieldOffsets {
                if this.awaitResumeOffsets.TryGetValue(state, out var resumeOffset) {
                    awaits.Add((yieldOffset, resumeOffset))
                }
            }
            return AsyncMethodSteppingInfo(this.outermostCatchHandlerOffset, awaits.ToImmutable())
        }
    }

    /// Issue #306: emits a single value expression onto the IL stack. Used by the constructor emitter to
    /// evaluate base-constructor argument expressions.
    /// @param expression The bound value expression to emit.
    func EmitValue(expression BoundExpression) -> this.EmitExpression(expression)

    /// Issue #306: emits base-constructor arguments, respecting (cref:RefKind) for by-ref base parameters.
    /// @param arguments The bound base-constructor argument expressions.
    /// @param refKinds The per-argument by-reference passing modes.
    func EmitBaseConstructorArguments(
        arguments ImmutableArray[BoundExpression],
        refKinds ImmutableArray[RefKind]
    ) -> this.EmitImportedCallArguments(arguments, refKinds)

    func EmitBlock(block BoundBlockStatement) {
        for statement in block.Statements {
            this.EmitStatement(statement)
        }
    }

    func EmitMethodBody(body BoundBlockStatement, alwaysAppendRet bool) {
        if this.runtimeAsyncStructThisCopySlot >= 0 && this.runtimeAsyncStructThisType != nil {
            this.il.OpCode(ILOpCode.Ldarg_0)
            this.il.OpCode(ILOpCode.Ldobj)
            this.il.Token(this.outer.userTokens.GetStructTypeToken(this.runtimeAsyncStructThisType!!))
            this.il.StoreLocal(this.runtimeAsyncStructThisCopySlot)
        }
        this.EmitBlock(body)
        let emitFallthroughGuard = !alwaysAppendRet && !this.currentPositionEndsInTerminator
        var fallthroughGuardLabel LabelHandle? = nil
        if emitFallthroughGuard && (this.fixedReturnLabel != nil) {
            fallthroughGuardLabel = this.il.DefineLabel()
            this.il.Branch(ILOpCode.Br, fallthroughGuardLabel!!)
        }
        if this.EmitFixedReturnEpilogue() {
            this.il.OpCode(ILOpCode.Ret)
            if !(fallthroughGuardLabel != nil) {
                return
            }
            this.il.MarkLabel(fallthroughGuardLabel)
        }
        if alwaysAppendRet {
            this.il.OpCode(ILOpCode.Ret)
        } else if emitFallthroughGuard {
            let constructor = BclMember.Ctor(typeof(InvalidOperationException), typeof(string))
            this.il.LoadString(
                this.outer.emitCtx.Metadata.GetOrAddUserString(DiagnosticDescriptors.NonVoidFallthroughGuardMessage)
            )
            this.il.OpCode(ILOpCode.Newobj)
            this.il.Token(this.outer.memberRefs.GetCtorReference(constructor))
            this.il.OpCode(ILOpCode.Throw)
        }
    }

    func EmitFixedReturnEpilogue() bool {
        if !(this.fixedReturnLabel != nil) {
            return false
        }
        this.il.MarkLabel(this.fixedReturnLabel!!)
        if this.fixedReturnSlot >= 0 {
            this.il.LoadLocal(this.fixedReturnSlot)
        }
        return true
    }

    private func GetFixedReturnLabel() LabelHandle {
        this.fixedReturnLabel ??= this.il.DefineLabel()
        return this.fixedReturnLabel!!
    }

    private func EmitBlockExpression(blockExpression BoundBlockExpression) {
        this.EmitBlockExpressionPrefix(blockExpression)
        this.EmitExpression(blockExpression.Expression)
    }

    private func EmitBlockExpressionPrefix(blockExpression BoundBlockExpression) {
        // Labels introduced inside an expression-position block (e.g. the
        // short-circuit gate emitted by InterpolatedStringHandlerLowerer)
        // are not seen by the function-level CollectStatements pre-pass,
        // which only walks statement positions. Pre-declare them here so
        // forward conditional branches can resolve their target handles.
        for statement in blockExpression.Statements {
            let nested = HashSet[BoundLabel]()
            this.CollectLabels(statement, nested)
            for label in nested {
                if !this.labels.ContainsKey(label) {
                    this.labels[label] = this.il.DefineLabel()
                }
            }
        }
        for statement in blockExpression.Statements {
            this.EmitStatement(statement)
        }
    }

    private func EmitStatement(statement BoundStatement) {
        let startOffset = this.il.Offset
        if statement.Syntax != nil {
            this.currentNode = statement
        }
        this.RecordSequencePointFor(statement)
        this.MaterializeSpilledStackAllocs(statement)
        switch statement {
            case block is BoundBlockStatement {
                this.EmitBlock(block)
            }
            case expr is BoundExpressionStatement {
                this.EmitExpression(expr.Expression)
                if expr.Expression.Type != TypeSymbol.Void && expr.Expression.Type != TypeSymbol.Never {
                    this.il.OpCode(ILOpCode.Pop)
                }
            }
            case ret is BoundReturnStatement {
                if ret.Expression is {} returnExpression {
                    // Issue #490 (ADR-0060 follow-up): a `return ref <lvalue>` arrives
                    // as a BoundAddressOfExpression wrapping the lvalue. Emit the address
                    // (ldloca / ldarga / ldflda / ldelema / dereferenced pointer) so the
                    // returned `T&` slot holds the managed pointer the signature declares.
                    if ret.IsRef && returnExpression is BoundAddressOfExpression addrOf {
                        this.EmitAddressOf(addrOf)
                    } else {
                        this.EmitExpression(returnExpression)
                    }
                    if returnExpression.Type == TypeSymbol.Never {
                        break
                    }
                }
                if this.protectedRegionStack.Count > 0 && this.hasFixedReturns {
                    if ret.Expression != nil {
                        this.il.StoreLocal(this.fixedReturnSlot)
                    }
                    this.il.Branch(ILOpCode.Leave, this.GetFixedReturnLabel())
                } else {
                    this.il.OpCode(ILOpCode.Ret)
                }
            }
            case decl is BoundVariableDeclaration {
                if decl.ConstantValue != nil ||
                    (
                    decl.Variable is GlobalVariableSymbol{IsConst: true} or
                        LocalVariableSymbol{CanInlineConstantValue: true}
                ) {
                    break // value inlined at read sites; initializer is a side-effect-free literal

                }
                let initializer = Invariant.Required(
                    decl.Initializer,
                    "every declaration the binder emits carries an initializer -- an unbindable one is recovered as a BoundErrorExpression, not as an absent initializer",
                    expression: "decl.Initializer"
                )
                this.EmitExpression(initializer)
                if initializer.Type != TypeSymbol.Never {
                    this.EmitStoreVariable(decl.Variable)
                }
            }
            case BoundLocalFunctionDeclaration { }
            case lbl is BoundLabelStatement {
                this.il.MarkLabel(this.labels[lbl.Label])
            }
            case g is BoundGotoStatement {
                this.EmitBranch(g.Label, conditional: nil, jumpIfTrue: false)
            }
            case cg is BoundConditionalGotoStatement {
                this.EmitBranch(cg.Label, conditional: cg.Condition, jumpIfTrue: cg.JumpIfTrue)
            }
            case tryStmt is BoundTryStatement {
                this.EmitTryStatement(tryStmt)
            }
            case throwStmt is BoundThrowStatement {
                this.EmitExpression(throwStmt.Expression)
                this.il.OpCode(ILOpCode.Throw)
            }
            case BoundRethrowStatement {
                // ADR-0176 (#3897): `rethrow` re-raises the exception the
                // enclosing CLR catch handler is processing. `rethrow` is not
                // `throw <expr>`: it preserves the original StackTrace, where
                // `throw` resets it to this site. The binder guarantees we are
                // lexically inside a catch handler.
                this.il.OpCode(ILOpCode.Rethrow)
            }
            case ps is BoundPatternSwitchStatement {
                this.EmitPatternSwitchStatement(ps)
            }
            case go_ is BoundGoStatement {
                this.EmitGoStatement(go_)
            }
            case fixedStmt is BoundFixedStatement {
                this.EmitFixedStatement(fixedStmt)
            }
            case BoundYieldStatement {
                EmitDiagnosticException.Throw(
                    statement.Syntax,
                    "Internal error: yield reached the emitter before iterator lowering."
                )
            }
            case awaitMarker is BoundAwaitSequencePoint {
                // ADR-0174 P3-8: the marker's offset is the yield/resume point
                // the Portable PDB async-stepping blob reports for this await.
                let markers = if awaitMarker.Kind == BoundNodeKind.AwaitYieldPoint {
                    this.awaitYieldOffsets
                } else {
                    this.awaitResumeOffsets
                }
                markers.TryAdd(awaitMarker.State, this.il.Offset)
                this.il.OpCode(ILOpCode.Nop)
            }
            default {
                EmitDiagnosticException.Throw(
                    statement.Syntax,
                    "Bound statement kind '${statement.Kind}' is not yet supported by the emitter."
                )
            }
        }
        if statement is BoundLabelStatement {
            this.currentPositionEndsInTerminator = false
        } else if !(statement is BoundBlockStatement) && this.il.Offset != startOffset {
            this.currentPositionEndsInTerminator = statement is BoundReturnStatement ||
                statement is BoundThrowStatement ||
                statement is BoundRethrowStatement ||
                statement is BoundGotoStatement ||
                ControlFlowGraph.HasNeverValue(statement)
        }
    }

    // Phase 4 (ADR-0027 §7.7a): record a sequence point for the current
    // statement before its first opcode lands in the IL stream. Structural
    // wrappers leave that offset to their first child statement (issue #5014).
    // BoundAwaitSequencePoint and synthesized statements map to hidden points.
    private func RecordSequencePointFor(statement BoundStatement) {
        switch statement {
            case BoundBlockStatement, BoundLabelStatement, BoundTryStatement {
                return
            }
        }
        this.RecordSequencePoint(
            if statement is BoundAwaitSequencePoint {
                nil
            } else {
                statement.Syntax
            }
        )
    }

    internal func RecordVisibleSequencePoint(syntax SyntaxNode?) {
        if syntax != nil {
            this.RecordSequencePoint(syntax)
        }
    }

    private func RecordSequencePoint(syntax SyntaxNode?) {
        if this.recordLocalSequencePoint is {} recordLocalSequencePoint {
            if this.il.Offset != this.lastSequencePointIlOffset {
                recordLocalSequencePoint(this.il.Offset, syntax)
                this.lastSequencePointIlOffset = this.il.Offset
            }
            return
        }
        if this.outer.emitCtx.Pdb == nil {
            return
        }
        let ilOffset = this.il.Offset
        if ilOffset == this.lastSequencePointIlOffset {
            // Avoid two consecutive records at the same IL offset — the
            // Portable PDB sequence-point encoding forbids δIL = 0 except
            // for the first record.
            return
        }
        if syntax == nil {
            this.sequencePoints.Add(SequencePoint.Hidden(ilOffset, document: default(DocumentHandle)))
            this.lastSequencePointIlOffset = ilOffset
            return
        }
        var location = syntax.Location
        if location.Text == nil {
            this.sequencePoints.Add(SequencePoint.Hidden(ilOffset, document: default(DocumentHandle)))
            this.lastSequencePointIlOffset = ilOffset
            return
        }
        let documentHandle = this.outer.emitCtx.Pdb!!.GetOrAddDocument(syntax.SyntaxTree)
        let positions = location.GetLineRange()
        this.sequencePoints.Add(
            SequencePoint(
                ilOffset: ilOffset,
                document: documentHandle,
                startLine: positions.StartLine + 1,
                startColumn: positions.StartCharacter + 1,
                endLine: positions.EndLine + 1,
                endColumn: positions.EndCharacter + 1
            )
        )
        this.lastSequencePointIlOffset = ilOffset
    }

    // Issue #1522: before a statement's own IL is emitted (evaluation stack is
    // empty here), materialise every spilled `stackalloc` sub-expression that
    // this statement contains, in source order, into its pre-allocated result
    // local. The `localloc` therefore runs at an empty stack, satisfying
    // ECMA-335 III.3.47; the original operand position later loads the result
    // local. Nested statements are handled by their own EmitStatement pass, so
    // this walker does not descend past the first statement boundary.
    private func MaterializeSpilledStackAllocs(statement BoundStatement) {
        if this.stackAllocResultSlots.Count == 0 {
            return
        }
        let spilled = List[BoundStackAllocExpression]()
        SpilledStackAllocCollector(this.stackAllocResultSlots, spilled).Visit(statement)
        for sa in spilled {
            if !this.materializedStackAllocs.Add(sa) {
                continue
            }
            this.EmitStackAllocCore(sa)
            this.il.StoreLocal(this.stackAllocResultSlots[sa])
        }
    }

    /// Gets the encoder's control-flow builder, which every body this emitter
    /// writes has: both callers that construct a MethodBodyEmitter --
    /// FunctionEmitter and ConstructorBodyEmitter -- build their
    /// (cref:InstructionEncoder) with one. (The synthesized bodies in
    /// DataStructSynthesizer do not, but they contain no protected region and
    /// never reach this emitter.)
    private prop ControlFlow ControlFlowBuilder -> Invariant.Required(
        this.il.ControlFlowBuilder,
        "FunctionEmitter and ConstructorBodyEmitter build every encoder this emitter writes into with a control-flow builder",
        expression: "this.il.ControlFlowBuilder"
    )

    /// Issue #4358: whether [`target`](paramref) is the natural
    /// structural delegate shape [`sourceFn`](paramref) materialises as
    /// — the same `System.Func`N` / `System.Action[`N]` definition
    /// `SignatureEncoder.ResolveDelegateClrType` builds for it.
    /// @remarks The name alone is not enough: a user assembly may declare its own
    /// `System.Func` (issue #2948 supports exactly that collision), which
    /// is a named delegate with a fixed signature. Comparing against the
    /// natural definition for THIS source also pins the arity, so a
    /// same-named delegate of a different arity can never qualify. Compared
    /// by full name and assembly identity, since the two may come from
    /// different reflection contexts (reference identity and
    /// `ClrTypeUtilities.AreSame`, which is full-name based, are not
    /// usable here).
    /// @param target The (possibly constructed) target delegate type.
    /// @param sourceFn The source function type.
    /// @returns `true` when the target is the natural shape.
    private func IsNaturalDelegateShapeOf(target Type?, sourceFn FunctionTypeSymbol) bool {
        let OpenDefinition = func (type Type) Type {
            return if type.IsGenericType && !type.IsGenericTypeDefinition {
                type.GetGenericTypeDefinition()
            } else {
                type
            }
        }
        // Func/Action stop at 16 parameters; a wider function type has no
        // natural shape to compare against (ResolveDelegateClrType would throw).
        if target == nil || sourceFn.ParameterTypes.Length > 16 {
            return false
        }
        let natural = this.outer.signatures.ResolveDelegateClrType(sourceFn)
        let targetDefinition = OpenDefinition(target)
        let naturalDefinition = OpenDefinition(natural)
        return string.Equals(targetDefinition.FullName, naturalDefinition.FullName, StringComparison.Ordinal) &&
            string.Equals(
            targetDefinition.Assembly.GetName().Name,
            naturalDefinition.Assembly.GetName().Name,
            StringComparison.Ordinal
        )
    }

    private func CollectLabels(statement BoundStatement, sink HashSet[BoundLabel]) {
        switch statement {
            case nil {
                return
            }
            case lbl is BoundLabelStatement {
                sink.Add(lbl.Label)
                return
            }
            case block is BoundBlockStatement {
                for s in block.Statements {
                    this.CollectLabels(s, sink)
                }
                return
            }
            case t is BoundTryStatement {
                this.CollectLabels(t.TryBlock, sink)
                for c in t.CatchClauses {
                    this.CollectLabels(c.Body, sink)
                }
                if t.FinallyBlock != nil {
                    this.CollectLabels(t.FinallyBlock, sink)
                }
                return
            }
            case fx is BoundFixedStatement {
                this.CollectLabels(fx.Body, sink)
                return
            }
            case es is BoundExpressionStatement {
                this.CollectLabelsInExpression(es.Expression, sink)
                return
            }
            case cg is BoundConditionalGotoStatement {
                this.CollectLabelsInExpression(cg.Condition, sink)
                return
            }
            case rs is BoundReturnStatement {
                this.CollectLabelsInExpression(rs.Expression, sink)
                return
            }
            default {
                // All other structured statements (if/for/while/...) are
                // flattened to BoundGotoStatement/BoundConditionalGotoStatement
                // by Lowerer before reaching the emitter. However, any
                // statement that carries a BoundExpression may transitively
                // contain a BoundBlockExpression (interpolated-string handler
                // gate, null-conditional capture, switch-expression spill,
                // ...) whose statement list introduces BoundLabelStatements.
                // Those labels are registered in this.labels by
                // EmitBlockExpression, but if they are not added here the
                // EmitBranch crossesRegion heuristic emits an illegal Leave
                // for a same-region goto (issue #418 / P1-4). Use a generic
                // walker as a safety net for any statement kind that might
                // carry an expression-position block.
                this.outer.slotPlanner.CollectExpressionBlockLabels(statement, sink)
                return
            }
        }
    }

    // Recursively collects BoundLabelStatement labels that live inside a
    // BoundExpression sub-tree. This is the inverse-side of CollectLabels
    // for expression-position blocks (BoundBlockExpression et al.).
    private func CollectLabelsInExpression(expression BoundExpression?, sink HashSet[BoundLabel]) {
        if expression == nil {
            return
        }
        this.outer.slotPlanner.CollectExpressionBlockLabels(expression, sink)
    }

    private func EmitBranch(target BoundLabel, conditional BoundExpression?, jumpIfTrue bool) {
        let targetHandle = this.labels[target]
        let crossesRegion = this.protectedRegionStack.Count > 0 && !this.protectedRegionStack.Peek().Contains(target)
        if conditional is BoundLiteralExpression{Value: bool value} {
            if value == jumpIfTrue {
                this.il.Branch(
                    if crossesRegion {
                        ILOpCode.Leave
                    } else {
                        ILOpCode.Br
                    },
                    targetHandle
                )
            }
            return
        }
        if conditional == nil {
            this.il.Branch(
                if crossesRegion {
                    ILOpCode.Leave
                } else {
                    ILOpCode.Br
                },
                targetHandle
            )
            return
        }
        if conditional.Type == TypeSymbol.Never {
            this.EmitExpression(conditional)
            return
        }
        if !crossesRegion {
            this.EmitConditionalGotoProbe(conditional)
            this.il.Branch(
                if jumpIfTrue {
                    ILOpCode.Brtrue
                } else {
                    ILOpCode.Brfalse
                },
                targetHandle
            )
            return
        }
        // Conditional goto that crosses a protected region boundary:
        // `leave` is not conditional, so emit the inverse branch over a
        // `leave` to the target.
        let skipLabel = this.il.DefineLabel()
        this.EmitConditionalGotoProbe(conditional)
        this.il.Branch(
            if jumpIfTrue {
                ILOpCode.Brfalse
            } else {
                ILOpCode.Brtrue
            },
            skipLabel
        )
        this.il.Branch(ILOpCode.Leave, targetHandle)
        this.il.MarkLabel(skipLabel)
    }

    // Issue #1700: a BoundConditionalGotoStatement whose condition is a
    // value-type `Nullable<T>` (e.g. the null-conditional-access spiller's
    // receiver capture for a struct/enum `T?`) cannot use `brtrue`/`brfalse`
    // directly on the loaded struct — that is invalid IL (ilverify
    // StackUnexpected: a Nullable<T> value has no valid truthy
    // interpretation). Mirror the `??`/`!!` null-probe shapes elsewhere in
    // this emitter: `box Nullable<T>` yields `null` when `HasValue == false`
    // and a boxed `T` otherwise (ECMA-335 §I.8.2.4), giving an object
    // reference that `brtrue`/`brfalse` can legally test. This covers BCL
    // value types, user-declared struct/enum underlyings (null ClrType during
    // emit — GetElementTypeToken already closes the TypeSpec over the emitted
    // TypeDef for those), and struct-constrained open type parameters
    // uniformly, since no reload of the boxed value is needed here (the
    // non-null branch re-reads the original capture/local, not this probe).
    private func EmitConditionalGotoProbe(conditional BoundExpression) {
        this.EmitExpression(conditional)
        if conditional.Type.IsValueTypeNullable {
            this.il.OpCode(ILOpCode.Box)
            this.il.Token(this.ResolveElementTypeToken(conditional.Type))
        }
    }

    private func GetMetadataTokenResolverFor(type TypeSymbol) MetadataUserTokenResolver {
        if this.outer.userTokens.TryGetMetadataResolver() is {} sharedResolver {
            return sharedResolver
        }
        if MethodBodyHandleQueries.TryFindAnyOwnerImageSet(type, out var imageSet) {
            let symbolEmitter = MetadataSymbolEmitter(
                this.outer.emitCtx.Metadata,
                this.outer.emitCtx.MetadataRows,
                this.outer.cache,
                imageSet,
                this.outer.remaps,
                this.outer.userTokens
            )
            return MetadataUserTokenResolver(
                this.outer.emitCtx.Metadata,
                this.outer.emitCtx.MetadataRows,
                this.outer.cache,
                symbolEmitter,
                this.outer.userTokens
            )
        }
        return this.outer.userTokens.GetMetadataResolver()
    }

    private func ResolveElementTypeToken(type TypeSymbol) EntityHandle {
        if MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(type) {
            return this.GetMetadataTokenResolverFor(type).ResolveTypeToken(type)
        }
        return this.outer.memberRefs.GetElementTypeToken(type)
    }

    private func ResolveExactTypeToken(type TypeSymbol) EntityHandle {
        if MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(type) {
            return this.GetMetadataTokenResolverFor(type).ResolveExactTypeToken(type)
        }
        return this.outer.memberRefs.GetExactTypeToken(type)
    }

    private func ResolveTypeOfToken(type TypeSymbol) EntityHandle {
        if MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(type) {
            return this.GetMetadataTokenResolverFor(type).ResolveExactTypeToken(type)
        }
        return this.outer.memberRefs.GetTypeOfToken(type)
    }

    private func ResolveNullableCtorToken(nullable TypeSymbol) EntityHandle {
        let underlying = if nullable.TryGetStatedNullableUnderlying(out var u) {
            u
        } else {
            nullable
        }
        if NullableLifting.RequiresSymbolicNullableGetValue(nullable) {
            if underlying is TypeParameterSymbol {
                return this.outer.memberRefs.GetNullableCtorMemberRefForOpenTypeParameter(nullable)
            }
            return this.outer.memberRefs.GetNullableCtorMemberRefForUserValueType(nullable)
        }
        if underlying is TypeParameterSymbol typeParameter && typeParameter.HasValueTypeConstraint {
            return this.outer.memberRefs.GetNullableCtorMemberRefForOpenTypeParameter(nullable)
        }
        if MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(underlying) {
            return this.ResolveHandleBackedNullableMemberRef(nullable, ".ctor")
        }
        let innerClr = MetadataTypeSymbolQueries.GetRequiredReflectionType(
            underlying,
            this.outer.emitCtx.References,
            "Nullable<${underlying.Name}> lift has no CLR underlying type."
        )
        if !NullableLifting.TryConstructNullable(this.outer.emitCtx.References, innerClr, out var nullableClr) {
            throw InvalidOperationException(
                "Cannot construct Nullable<${innerClr.FullName}>: System.Nullable`1 is not resolvable in the reference set."
            )
        }
        let nullableInnerArg = nullableClr.GetGenericArguments()[0]
        let ctor = nullableClr.GetConstructor([]Type{nullableInnerArg}) ??
            throw InvalidOperationException("Nullable<${nullableInnerArg.FullName}> has no single-arg constructor.")
        return this.outer.memberRefs.GetCtorReference(ctor)
    }

    private func ResolveNullableTypeToken(nullable TypeSymbol) EntityHandle {
        let underlying = if nullable.TryGetStatedNullableUnderlying(out var u) {
            u
        } else {
            nullable
        }
        if NullableLifting.RequiresSymbolicNullableGetValue(nullable) ||
            MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(underlying) ||
            !MethodBodyHandleQueries.IsValueType(underlying) {
            return this.ResolveElementTypeToken(nullable)
        }
        let innerClr = MetadataTypeSymbolQueries.GetRequiredReflectionType(
            underlying,
            this.outer.emitCtx.References,
            "Nullable<${underlying.Name}> has no CLR underlying type."
        )
        if !NullableLifting.TryConstructNullable(this.outer.emitCtx.References, innerClr, out var nullableClr) {
            throw InvalidOperationException(
                "Cannot construct Nullable<${innerClr.FullName}>: System.Nullable`1 is not resolvable in the reference set."
            )
        }
        return this.outer.memberRefs.GetTypeHandleForMember(nullableClr)
    }

    private func ResolveNullableHasValueToken(nullable TypeSymbol) MemberReferenceHandle {
        let underlying = if nullable.TryGetStatedNullableUnderlying(out var u) {
            u
        } else {
            nullable
        }
        if NullableLifting.RequiresSymbolicNullableGetValue(nullable) {
            return this.outer.memberRefs.GetNullableGetHasValueMemberRefForUserValueType(nullable)
        }
        if MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(underlying) {
            return this.ResolveHandleBackedNullableMemberRef(nullable, "get_HasValue")
        }
        let innerClr = MetadataTypeSymbolQueries.GetRequiredReflectionType(
            underlying,
            this.outer.emitCtx.References,
            "a runtime nullable type has a CLR underlying type"
        )
        return this.outer.wellKnown.GetNullableGetHasValueReference(innerClr)
    }

    private func ResolveNullableGetValueToken(nullable TypeSymbol) MemberReferenceHandle {
        let underlying = if nullable.TryGetStatedNullableUnderlying(out var u) {
            u
        } else {
            nullable
        }
        if NullableLifting.RequiresSymbolicNullableGetValue(nullable) {
            return this.outer.memberRefs.GetNullableGetValueMemberRefForUserValueType(nullable)
        }
        if MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(underlying) {
            return this.ResolveHandleBackedNullableMemberRef(nullable, "get_Value")
        }
        let innerClr = MetadataTypeSymbolQueries.GetRequiredReflectionType(
            underlying,
            this.outer.emitCtx.References,
            "a runtime nullable type has a CLR underlying type"
        )
        return this.outer.wellKnown.GetNullableGetValueReference(innerClr)
    }

    private func ResolveNullableGetValueOrDefaultToken(nullable TypeSymbol) MemberReferenceHandle {
        let underlying = if nullable.TryGetStatedNullableUnderlying(out var u) {
            u
        } else {
            nullable
        }
        if NullableLifting.RequiresSymbolicNullableGetValue(nullable) {
            return this.outer.memberRefs.GetNullableGetValueMemberRefForUserValueType(nullable)
        }
        if MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(underlying) {
            return this.ResolveHandleBackedNullableMemberRef(nullable, "GetValueOrDefault")
        }
        let innerClr = MetadataTypeSymbolQueries.GetRequiredReflectionType(
            underlying,
            this.outer.emitCtx.References,
            "Nullable<${underlying.Name}> has no CLR underlying type."
        )
        return this.outer.wellKnown.GetNullableGetValueOrDefaultReference(innerClr)
    }

    private func ResolveHandleBackedNullableMemberRef(nullable TypeSymbol, memberName string) MemberReferenceHandle {
        let parent = this.GetMetadataTokenResolverFor(nullable).ResolveTypeToken(nullable)
        let sigBlob = BlobBuilder()
        if string.Equals(memberName, ".ctor", StringComparison.Ordinal) {
            BlobEncoder(sigBlob).MethodSignature(isInstanceMethod: true).Parameters(
                parameterCount: 1,
                returnType: (r ReturnTypeEncoder) -> r.Void(),
                parameters: (ps ParametersEncoder) -> {
                    ps.AddParameter().Type().GenericTypeParameter(0)
                }
            )
        } else if string.Equals(memberName, "get_HasValue", StringComparison.Ordinal) {
            BlobEncoder(sigBlob).MethodSignature(isInstanceMethod: true).Parameters(
                parameterCount: 0,
                returnType: (r ReturnTypeEncoder) -> r.Type().Boolean(),
                parameters: (_ ParametersEncoder) -> { }
            )
        } else {
            BlobEncoder(sigBlob).MethodSignature(isInstanceMethod: true).Parameters(
                parameterCount: 0,
                returnType: (r ReturnTypeEncoder) -> r.Type().GenericTypeParameter(0),
                parameters: (_ ParametersEncoder) -> { }
            )
        }
        return this
            .outer
            .emitCtx
            .MetadataRows
            .AddMemberReference(
            parent: parent,
            name: this.outer.emitCtx.Metadata.GetOrAddString(memberName),
            signature: this.outer.emitCtx.Metadata.GetOrAddBlob(sigBlob)
        )
    }

    private func ResolveHandleBackedDelegateCtorToken(delegateType TypeSymbol) EntityHandle {
        if MethodBodyHandleQueries.TryFindMetadataDelegateCtor(delegateType, out var ctor) {
            return this.GetMetadataTokenResolverFor(delegateType).ResolveConstructorToken(ctor, delegateType)
        }
        let parent = this.GetMetadataTokenResolverFor(delegateType).ResolveExactTypeToken(delegateType)
        let sigBlob = BlobBuilder()
        BlobEncoder(sigBlob).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            returnType: (r ReturnTypeEncoder) -> r.Void(),
            parameters: (ps ParametersEncoder) -> {
                ps.AddParameter().Type().Object()
                ps.AddParameter().Type().IntPtr()
            }
        )
        return this
            .outer
            .emitCtx
            .MetadataRows
            .AddMemberReference(
            parent: parent,
            name: this.outer.emitCtx.Metadata.GetOrAddString(".ctor"),
            signature: this.outer.emitCtx.Metadata.GetOrAddBlob(sigBlob)
        )
    }

    private func ResolveHandleBackedDelegateInvokeToken(delegateType TypeSymbol) EntityHandle {
        if !MethodBodyHandleQueries.TryFindMetadataMethod(
            delegateType,
            "Invoke",
            paramCount: -1,
            requirePublicInstance: false,
            out var invoke
        ) {
            throw InvalidOperationException("Delegate type '${delegateType.Name}' has no Invoke method.")
        }
        return this.GetMetadataTokenResolverFor(delegateType).ResolveMethodToken(invoke, delegateType)
    }

    private func ResolveFunctionDelegateTypeSpec(fnType FunctionTypeSymbol) EntityHandle {
        if MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(fnType) {
            return this.GetMetadataTokenResolverFor(fnType).ResolveExactTypeToken(fnType)
        }
        return this.outer.memberRefs.GetFunctionDelegateTypeSpec(fnType)
    }

    private func ResolveFunctionDelegateCtorRef(fnType FunctionTypeSymbol) EntityHandle {
        if MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(fnType) {
            let parent = this.GetMetadataTokenResolverFor(fnType).ResolveExactTypeToken(fnType)
            let sigBlob = BlobBuilder()
            BlobEncoder(sigBlob).MethodSignature(isInstanceMethod: true).Parameters(
                2,
                returnType: (r ReturnTypeEncoder) -> r.Void(),
                parameters: (ps ParametersEncoder) -> {
                    ps.AddParameter().Type().Object()
                    ps.AddParameter().Type().IntPtr()
                }
            )
            return this
                .outer
                .emitCtx
                .MetadataRows
                .AddMemberReference(
                parent: parent,
                name: this.outer.emitCtx.Metadata.GetOrAddString(".ctor"),
                signature: this.outer.emitCtx.Metadata.GetOrAddBlob(sigBlob)
            )
        }
        return this.outer.memberRefs.GetFunctionDelegateCtorRef(fnType)
    }

    private func ResolveFunctionDelegateInvokeRef(fnType FunctionTypeSymbol) EntityHandle {
        if MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(fnType) {
            let parent = this.GetMetadataTokenResolverFor(fnType).ResolveExactTypeToken(fnType)
            let isVoid = FunctionTypeSymbol.IsVoidReturn(fnType.ReturnType)
            let paramCount = fnType.ParameterTypes.Length
            let sigBlob = BlobBuilder()
            BlobEncoder(sigBlob).MethodSignature(isInstanceMethod: true).Parameters(
                paramCount,
                returnType: (r ReturnTypeEncoder) -> {
                    if isVoid {
                        r.Void()
                    } else {
                        r.Type().GenericTypeParameter(paramCount)
                    }
                },
                parameters: (ps ParametersEncoder) -> {
                    for var i = 0; i < paramCount; i++ {
                        ps.AddParameter().Type().GenericTypeParameter(i)
                    }
                }
            )
            return this
                .outer
                .emitCtx
                .MetadataRows
                .AddMemberReference(
                parent: parent,
                name: this.outer.emitCtx.Metadata.GetOrAddString("Invoke"),
                signature: this.outer.emitCtx.Metadata.GetOrAddBlob(sigBlob)
            )
        }
        return this.outer.memberRefs.GetFunctionDelegateInvokeRef(fnType)
    }

    private func ResolveMapMemberRef(mapType MapTypeSymbol, memberName string) MemberReferenceHandle {
        if !MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(mapType) {
            return switch memberName {
                case ".ctor": this.outer.memberRefs.GetMapCtorReference(mapType)
                case "set_Item": this.outer.memberRefs.GetMapSetItemReference(mapType)
                case "TryGetValue": this.outer.memberRefs.GetMapTryGetValueReference(mapType)
                case "get_Count": this.outer.memberRefs.GetMapGetCountReference(mapType)
                default: throw InvalidOperationException("Unsupported map member '$memberName'.")
            }
        }
        let parent = this.GetMetadataTokenResolverFor(mapType).ResolveExactTypeToken(mapType)
        let sigBlob = BlobBuilder()
        switch memberName {
            case ".ctor" {
                BlobEncoder(sigBlob).MethodSignature(isInstanceMethod: true).Parameters(
                    0,
                    returnType: (r ReturnTypeEncoder) -> r.Void(),
                    parameters: (_ ParametersEncoder) -> { }
                )
            }
            case "set_Item" {
                BlobEncoder(sigBlob).MethodSignature(isInstanceMethod: true).Parameters(
                    2,
                    returnType: (r ReturnTypeEncoder) -> r.Void(),
                    parameters: (ps ParametersEncoder) -> {
                        ps.AddParameter().Type().GenericTypeParameter(0)
                        ps.AddParameter().Type().GenericTypeParameter(1)
                    }
                )
            }
            case "TryGetValue" {
                BlobEncoder(sigBlob).MethodSignature(isInstanceMethod: true).Parameters(
                    2,
                    returnType: (r ReturnTypeEncoder) -> r.Type().Boolean(),
                    parameters: (ps ParametersEncoder) -> {
                        ps.AddParameter().Type().GenericTypeParameter(0)
                        ps.AddParameter().Type(isByRef: true).GenericTypeParameter(1)
                    }
                )
            }
            case "get_Count" {
                BlobEncoder(sigBlob).MethodSignature(isInstanceMethod: true).Parameters(
                    0,
                    returnType: (r ReturnTypeEncoder) -> r.Type().Int32(),
                    parameters: (_ ParametersEncoder) -> { }
                )
            }
            default {
                throw InvalidOperationException("Unsupported map member '$memberName'.")
            }
        }
        return this
            .outer
            .emitCtx
            .MetadataRows
            .AddMemberReference(
            parent: parent,
            name: this.outer.emitCtx.Metadata.GetOrAddString(memberName),
            signature: this.outer.emitCtx.Metadata.GetOrAddBlob(sigBlob)
        )
    }

    private func ResolveTupleCtorRef(tupleType TupleTypeSymbol, start int32, count int32) MemberReferenceHandle {
        if !MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(tupleType) {
            return this.outer.memberRefs.GetTupleCtorReference(tupleType, start, count)
        }
        let parent = this.ResolveHandleBackedTupleTypeSpec(tupleType, start, count)
        let paramCount = if count > 7 {
            8
        } else {
            count
        }
        let sigBlob = BlobBuilder()
        BlobEncoder(sigBlob).MethodSignature(isInstanceMethod: true).Parameters(
            paramCount,
            returnType: (r ReturnTypeEncoder) -> r.Void(),
            parameters: (ps ParametersEncoder) -> {
                for var i = 0; i < paramCount; i++ {
                    ps.AddParameter().Type().GenericTypeParameter(i)
                }
            }
        )
        return this
            .outer
            .emitCtx
            .MetadataRows
            .AddMemberReference(
            parent: parent,
            name: this.outer.emitCtx.Metadata.GetOrAddString(".ctor"),
            signature: this.outer.emitCtx.Metadata.GetOrAddBlob(sigBlob)
        )
    }

    private func ResolveTupleFieldRef(
        tupleType TupleTypeSymbol,
        start int32,
        count int32,
        fieldName string,
        fieldGenericArgIndex int32
    ) MemberReferenceHandle {
        if !MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(tupleType) {
            return this.outer.memberRefs.GetTupleFieldReference(tupleType, start, count, fieldName)
        }
        let parent = this.ResolveHandleBackedTupleTypeSpec(tupleType, start, count)
        let sigBlob = BlobBuilder()
        BlobEncoder(sigBlob).FieldSignature().GenericTypeParameter(fieldGenericArgIndex)
        return this
            .outer
            .emitCtx
            .MetadataRows
            .AddMemberReference(
            parent: parent,
            name: this.outer.emitCtx.Metadata.GetOrAddString(fieldName),
            signature: this.outer.emitCtx.Metadata.GetOrAddBlob(sigBlob)
        )
    }

    private func ResolveHandleBackedTupleTypeSpec(tupleType TupleTypeSymbol, start int32, count int32) EntityHandle {
        let resolver = this.GetMetadataTokenResolverFor(tupleType)
        let symbolEmitter = resolver.SymbolEmitter
        let sigBlob = BlobBuilder()
        this.EncodeHandleBackedTupleSignature(
            symbolEmitter,
            BlobEncoder(sigBlob).TypeSpecificationSignature(),
            tupleType,
            start,
            count
        )
        return this.outer.emitCtx.MetadataRows.AddTypeSpecification(this.outer.emitCtx.Metadata.GetOrAddBlob(sigBlob))
    }

    private func EncodeHandleBackedTupleSignature(
        symbolEmitter MetadataSymbolEmitter,
        encoder SignatureTypeEncoder,
        tupleType TupleTypeSymbol,
        start int32,
        count int32
    ) {
        let arity = if count > 7 {
            8
        } else {
            count
        }
        let special = switch arity {
            case 1: SpecialType.ValueTuple1
            case 2: SpecialType.ValueTuple2
            case 3: SpecialType.ValueTuple3
            case 4: SpecialType.ValueTuple4
            case 5: SpecialType.ValueTuple5
            case 6: SpecialType.ValueTuple6
            case 7: SpecialType.ValueTuple7
            default: SpecialType.ValueTuple8
        }
        if !symbolEmitter.TryGetWellKnownTypeReference(special, out var tupleRef) {
            throw InvalidOperationException("System.ValueTuple`$arity is not available in the reference image set.")
        }
        let gi = encoder.GenericInstantiation(tupleRef, genericArgumentCount: arity, isValueType: true)
        let directCount = Math.Min(count, 7)
        for var i = 0; i < directCount; i++ {
            symbolEmitter.EncodeType(gi.AddArgument(), tupleType.ElementTypes[start + i], applyRemaps: true)
        }
        if count > 7 {
            this.EncodeHandleBackedTupleSignature(symbolEmitter, gi.AddArgument(), tupleType, start + 7, count - 7)
        }
    }

    private func EmitUnsafeGenericHelperCall(
        openReflectionMethod MethodInfo,
        methodName string,
        pointeeType TypeSymbol
    ) {
        if MethodBodyHandleQueries.ContainsHandleBackedMetadataSymbol(pointeeType) {
            let resolver = this.GetMetadataTokenResolverFor(pointeeType)
            if MethodBodyHandleQueries.TryFindMetadataUnsafeGenericMethod(
                resolver.SymbolEmitter.ImageSet,
                methodName,
                out var mdMethod
            ) {
                let handle = resolver.ResolveMethodToken(
                    mdMethod,
                    containingType: nil,
                    methodTypeArguments: ImmutableArray.Create(pointeeType)
                )
                this.il.Call(handle)
                return
            }
        }
        let rawPointeeType = if MetadataTypeSymbolQueries.TryGetReflectionType(
            pointeeType,
            this.outer.emitCtx.References,
            out var resolvedPointee
        ) {
            resolvedPointee
        } else {
            typeof(object)
        }
        let projectedPointeeType = this
            .outer
            .emitCtx
            .References
            .ProjectClrType(rawPointeeType, this.outer.emitCtx.ConsumerAssemblyName) ??
            rawPointeeType
        let closed = PinningShapes.CloseOver(openReflectionMethod, projectedPointeeType)
        let symbolicTypeArguments = ImmutableArray.Create[TypeSymbol?](pointeeType)
        this.il.Call(this.outer.memberRefs.GetMethodEntityHandle(closed, typeArgSymbols: symbolicTypeArguments))
    }

    private class ReceiverMutationDetector : BoundTreeWalker {
        private let receiver VariableSymbol

        init(receiver VariableSymbol) {
            this.receiver = receiver
        }

        prop Found bool {
            get;
            private set;
        }

        protected override func VisitAssignmentExpression(node BoundAssignmentExpression) {
            if object.ReferenceEquals(node.Variable, this.receiver) {
                this.Found = true
            }
            base.VisitAssignmentExpression(node)
        }
    }

    // Issue #1522: collects the spilled `stackalloc` sub-expressions directly
    // contained in a single statement, in source (evaluation) order, without
    // descending into nested statements (each of those runs its own
    // materialisation pass in EmitStatement).
    private class SpilledStackAllocCollector : BoundTreeWalker {
        private let spilled IReadOnlyDictionary[BoundStackAllocExpression, int32]
        private let sink List[BoundStackAllocExpression]
        private var entered bool

        init(spilled IReadOnlyDictionary[BoundStackAllocExpression, int32], sink List[BoundStackAllocExpression]) {
            this.spilled = spilled
            this.sink = sink
        }

        override func VisitStatement(node BoundStatement?) {
            if node == nil {
                return
            }
            if this.entered {
                return
            }
            this.entered = true
            base.VisitStatement(node)
        }

        override func VisitExpression(node BoundExpression?) {
            if node == nil {
                return
            }
            // Post-order: a stackalloc nested inside another spilled
            // stackalloc's count/initializer must be materialised first so the
            // outer materialisation reads it back with an empty stack.
            base.VisitExpression(node)
            if node is BoundStackAllocExpression sa && this.spilled.ContainsKey(sa) {
                this.sink.Add(sa)
            }
        }
    }

    private func GetChannelMethodEntityHandle(method MethodInfo, elementType TypeSymbol) EntityHandle {
        let closedCarrier = Invariant.Required(
            method.DeclaringType,
            "a channel member is looked up on a constructed Channel/ChannelReader/ChannelWriter type, which declares it",
            expression: "method.DeclaringType"
        )
        let openDefinition = closedCarrier.GetGenericTypeDefinition()
        return this
            .outer
            .memberRefs
            .GetMethodEntityHandle(method, ResolveChannelContainerSymbol(closedCarrier, openDefinition, elementType))
    }

    private func GetChannelGenericMethodEntityHandle(method MethodInfo, elementType TypeSymbol) EntityHandle -> this
        .outer
        .memberRefs
        .GetMethodEntityHandle(method, ToNullableTypeArguments(ResolveChannelMethodTypeArguments(elementType)))

    shared {
        private func IsObjectStackType(type TypeSymbol) bool {
            if MetadataTypeSymbolQueries.IsObjectType(type) {
                return true
            }
            return type is TypeParameterSymbol ||
                (type is ImportedTypeSymbol imported && imported.HasTypeParameterArgument) ||
                (type is ConstructedMetadataTypeSymbol constructed && TypeSymbol.ContainsTypeParameter(constructed)) ||
                (type is FunctionTypeSymbol fn && TypeSymbol.ContainsTypeParameter(fn))
        }

        private func GetEnumUnderlyingTypeSymbol(type TypeSymbol?) TypeSymbol? ->
        MethodBodyHandleQueries.GetEnumUnderlyingTypeSymbol(type)

        private func IsInterfaceTargetType(type TypeSymbol?) bool -> MethodBodyHandleQueries.IsInterfaceTargetType(type)

        private func IsInterfaceSourceType(type TypeSymbol?) bool -> IsInterfaceTargetType(type)

        private func IsExplicitUnboxingSourceType(type TypeSymbol) bool {
            let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type.StripToBareShape())
            return MetadataTypeSymbolQueries.IsObjectType(bare) || MethodBodyHandleQueries.IsValueTypeOrEnumBase(
                bare
            ) ||
                IsInterfaceSourceType(bare)
        }

        private func IsReferenceCompatible(a TypeSymbol?, b TypeSymbol?) bool {
            let annotatedA = a
            let annotatedB = b
            var a = a
            var b = b
            // Issue #3501: inner generic nullability metadata does not change the
            // CLR reference shape — mirror ClassifyCore's unwrap so an annotated
            // imported target (e.g. the `IEqualityComparer<T>?` constructor
            // parameter surfaced through the MetadataLoadContext) matches the
            // same arms its bare shape would.
            a = MethodBodyHandleQueries.UnwrapModifiersAndAnnotations(a)
            b = MethodBodyHandleQueries.UnwrapModifiersAndAnnotations(b)
            if a == b {
                return true
            }
            if a is StructSymbol aSelfStruct &&
                b is StructSymbol bSelfStruct &&
                Conversion.AreSameConstructedStructIdentity(aSelfStruct, bSelfStruct) {
                return true
            }
            if a is DelegateTypeSymbol aDelegate &&
                b is DelegateTypeSymbol bDelegate &&
                Conversion.AreSameConstructedDelegateIdentity(aDelegate, bDelegate) {
                return true
            }
            if MethodBodyHandleQueries.SameClosedReferenceShape(a, b) {
                return true
            }
            // ADR-0045: any reference type widens to `object` at the IL
            // level as a no-op; the slot already holds the reference.
            if MetadataTypeSymbolQueries.IsObjectType(b) && MethodBodyHandleQueries.IsImportedReferenceType(a) {
                return true
            }
            if MetadataTypeSymbolQueries.IsObjectType(b) && a is StructSymbol userClass && userClass.IsClass {
                return true
            }
            if a is InterfaceSymbol srcInterface {
                if MetadataTypeSymbolQueries.IsObjectType(b) {
                    return true
                }
                if b is InterfaceSymbol targetBaseInterface {
                    for baseInterface in srcInterface.SelfAndAllBaseInterfaces() {
                        if baseInterface == targetBaseInterface {
                            return true
                        }
                        if Conversion.IsVarianceCompatibleInterfaceConversion(baseInterface, targetBaseInterface) {
                            return true
                        }
                    }
                }
                if b != nil && Conversion.IsRepresentationPreservingImplicit(srcInterface, b) {
                    return true
                }
                if MetadataTypeSymbolQueries.IsImportedInterface(b) {
                    for iface in srcInterface.SelfAndAllBaseInterfaces() {
                        for baseClrInterface in iface.BaseClrInterfaces {
                            if MethodBodyHandleQueries.AreSameRuntimeType(baseClrInterface, b) ||
                                MethodBodyHandleQueries.IsReferenceOrInterfaceAssignable(baseClrInterface, b) {
                                return true
                            }
                        }
                    }
                }
            }
            if a != nil && !(a is TypeParameterSymbol) && Conversion.IsReferenceLikeTarget(a) &&
                MetadataTypeSymbolQueries.IsObjectType(b) {
                return true
            }
            if a is SliceTypeSymbol aSliceToSeq &&
                b is SequenceTypeSymbol bSeqFromSlice &&
                aSliceToSeq.ElementType == bSeqFromSlice.ElementType {
                return true
            }
            if a != nil && SequenceTypeSymbol.TryGetEnumerableInterfaceShape(a, out var aEnumerableDefinition, out _) &&
                aEnumerableDefinition?.FullName == "System.Collections.Generic.IEnumerable`1" &&
                MetadataTypeSymbolQueries.HasFullName(b, "System.Collections.IEnumerable") {
                return true
            }
            if a is StructSymbol aClass && b is StructSymbol bClass && aClass.IsClass && bClass.IsClass {
                let aClassChain = aClass.GetHierarchy()
                for var level = 1; level < aClassChain.Count; level++ {
                    let c = aClassChain[level]
                    if c == bClass || object.ReferenceEquals(c.Definition, bClass.Definition) {
                        return true
                    }
                }
            }
            if a is StructSymbol srcClass && srcClass.IsClass && b is InterfaceSymbol targetIface {
                for c in srcClass.GetHierarchy() {
                    for iface in c.Interfaces {
                        if iface == targetIface || Conversion.IsVarianceCompatibleInterfaceConversion(
                            iface,
                            targetIface
                        ) {
                            return true
                        }
                    }
                }
            }
            // Reuse the nominal classifier for source-class upcasts, including symbolic imported bases (#5388, #4731).
            if a is StructSymbol srcClass2 && srcClass2.IsClass && b != nil {
                if Conversion.IsRepresentationPreservingImplicit(srcClass2, b) {
                    return true
                }
            }
            // Issue #323: any delegate-typed value widens to System.Delegate / System.MulticastDelegate as a no-op.
            if MethodBodyHandleQueries.IsSystemDelegateBase(b) && MethodBodyHandleQueries.IsAnyDelegateType(a) {
                return true
            }
            if (
                MethodBodyHandleQueries.IsImportedNonArrayReferenceType(a) ||
                    (a is SequenceTypeSymbol or AsyncSequenceTypeSymbol)
            ) &&
                (
                b is ImportedTypeSymbol or
                    MetadataTypeSymbol or
                    ConstructedMetadataTypeSymbol or
                    SequenceTypeSymbol or
                    AsyncSequenceTypeSymbol
            ) &&
                Conversion.ClassifyNonStructural(annotatedA!!, annotatedB!!) is {Exists: true, IsImplicit: true} {
                return true
            }
            if MethodBodyHandleQueries.IsArrayType(a) &&
                (MethodBodyHandleQueries.IsArrayType(b) || MetadataTypeSymbolQueries.IsImportedInterface(b)) {
                return Conversion.ClassifyNonStructural(annotatedA!!, annotatedB!!) is {Exists: true, IsImplicit: true}
            }
            // Standard CLR reference upcast and interface implementation across handle-backed and legacy models.
            // Never classify a type parameter (bare or reference-nullable) as a no-op widening here: ILVerify
            // requires `box !T` on the evaluation stack even for `T : class` / `T : Base` when widening to
            // `object`, a base class, or an interface.
            if !(a is TypeParameterSymbol) &&
                !(a != nil && a.TryGetStatedNullableUnderlying(out var aTpInner) && aTpInner is TypeParameterSymbol) &&
                MethodBodyHandleQueries.IsReferenceOrInterfaceAssignable(a, b) {
                return true
            }
            if (a is SliceTypeSymbol or ArrayTypeSymbol or RectangularArrayTypeSymbol or MetadataArrayTypeSymbol) &&
                MethodBodyHandleQueries.IsArraySupertype(b) {
                return true
            }
            return false
        }

        private func IsSystemDelegateHostType(type Type?) bool {
            if type == nil {
                return false
            }
            let fullName = type.FullName
            return string.Equals(fullName, "System.Delegate", StringComparison.Ordinal) || string.Equals(
                fullName,
                "System.MulticastDelegate",
                StringComparison.Ordinal
            )
        }

        private func IsUnsignedOrChar(t TypeSymbol) bool {
            if t == TypeSymbol.UInt8 ||
                t == TypeSymbol.UInt16 ||
                t == TypeSymbol.UInt32 ||
                t == TypeSymbol.UInt64 ||
                t == TypeSymbol.NUInt ||
                t == TypeSymbol.Char {
                return true
            }
            if EnumOperatorTable.IsUnsignedEnumUnderlying(t) {
                return true
            }
            return false
        }

        private func IsReferenceTypeElement(elementType TypeSymbol) bool ->
        MethodBodyHandleQueries.IsReferenceTypeElement(elementType)

        private func ValueExpressionMutatesReceiver(value BoundExpression?, receiver VariableSymbol?) bool {
            if value == nil || receiver == nil {
                return false
            }
            let detector = ReceiverMutationDetector(receiver)
            detector.Visit(value)
            return detector.Found
        }

        internal func ResolveChannelElementClrType(elementType TypeSymbol) Type {
            let clr Type? = NullableTypeSymbol.GetEffectiveClrType(elementType)
            return if clr != nil && IsRuntimeProvidedType(clr) {
                clr
            } else {
                typeof(object)
            }
        }

        internal func ChannelElementNeedsSymbolicType(elementType TypeSymbol) bool ->
        !MetadataTypeSymbolQueries.TryGetLegacyClrType(elementType, out var elemClr) ||
            !IsRuntimeProvidedType(elemClr) ||
            TypeSymbol.RequiresSymbolicProjection(elementType)

        // Whether `type` is provided by the live runtime's own loader (a
        // System.RuntimeType), i.e. safe to close open runtime generics over and
        // reflect on. MetadataLoadContext RoTypes (and any other non-runtime
        // Type implementation) are not.
        private func IsRuntimeProvidedType(type Type) bool -> type.GetType() == typeof(object).GetType()

        private func ResolveChannelContainerSymbol(
            closedCarrier Type,
            openDefinition Type,
            elementType TypeSymbol
        ) TypeSymbol? -> if ChannelElementNeedsSymbolicType(elementType) {
            ImportedTypeSymbol.GetConstructed(
                closedCarrier,
                openDefinition,
                ImmutableArray.CreateRange(Enumerable.Repeat(elementType, openDefinition.GetGenericArguments().Length))
            )
        } else {
            default(ImportedTypeSymbol?)
        }

        private func ResolveChannelMethodTypeArguments(elementType TypeSymbol) ImmutableArray[
            TypeSymbol
        ] -> if ChannelElementNeedsSymbolicType(elementType) {
            ImmutableArray.Create(elementType)
        } else {
            default(ImmutableArray[TypeSymbol])
        }

        private func ToNullableTypeArguments(typeArguments ImmutableArray[TypeSymbol]) ImmutableArray[
            TypeSymbol?
        ] -> if typeArguments.IsDefault {
            default(ImmutableArray[TypeSymbol?])
        } else {
            typeArguments.Select((typeArgument TypeSymbol) -> cast[TypeSymbol?](typeArgument)).ToImmutableArray()
        }
    }
}
