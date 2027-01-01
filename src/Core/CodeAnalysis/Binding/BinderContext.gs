// <copyright file="BinderContext.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Lowering.Async
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.CodeAnalysis
import System.Linq
import System.Reflection

/// Cross-cutting state shared across a single (cref:Binder) instance
/// and (in subsequent extraction PRs) the components a (cref:Binder)
/// composes — `MemberLookup`, `ConversionClassifier`,
/// `OverloadResolver`, and so on.
/// @remarks PR-B-1 introduces this type as the foundation for the Binder decomposition
/// described in the repository-level decomposition plan. No methods are moved
/// in this PR; only the cross-cutting state that downstream extractions will
/// need to consume via constructor injection is centralised here.
///
/// State that is deliberately <em>not</em> on (cref:BinderContext):
/// the per-binder (cref:FunctionSymbol) (it is per-binder, not cross-
/// cutting), the pending interface-implementation checks list (declaration-
/// specific; moves in PR-B-8), and the static readonly attribute-target
/// hashsets (they are constants).
internal class BinderContext {
    internal var RecordAttributeApplication((BoundAttribute) -> void)?
    internal var RecordUseSiteSelection((TextLocation, object?, string?, bool) -> void)?
    internal var CompleteUseSiteExpression((SyntaxNode, BoundExpression) -> void)?
    internal var RecordImplicitUseSiteExpression((SyntaxNode, BoundExpression) -> void)?

    internal func UseSiteSelections(location TextLocation) UseSiteSelectionRecorder ->
    UseSiteSelectionRecorder(location, RecordUseSiteSelection, RootScope.References)

    /// Counter used to allocate unique (cref:BoundLabel) identifiers.
    /// Mutated in place by callers (sometimes via
    /// (cref:System.Threading.Interlocked.Increment(ref int))), so it
    /// must remain a field rather than a property.
    var LabelCounter int32

    /// Counter used to allocate unique synthetic-local names for null-
    /// conditional receiver captures. Mutated in place by callers.
    var NullConditionalCaptureCounter int32

    /// Issue #1238: set transiently by the argument-binding loops just before
    /// eagerly binding a top-level conditional (`if`/`else`),
    /// ternary, or `switch`-expression argument that has no target type
    /// yet. When set, those branchy binders suppress a no-common-type
    /// unification failure (instead of reporting it) and return a placeholder
    /// carrying the original syntax, so the argument can be re-bound with the
    /// resolved parameter type as its target once overload resolution picks the
    /// applicable method/constructor. The flag is read-and-cleared by the
    /// branchy binder so nested sub-expressions bind with normal (non-deferred)
    /// semantics.
    var DeferTargetlessConditional bool

    /// Issue #7336: the `??` expressions bound without a target whose left operand typed a bare
    /// `default` from a type-parameter sibling. That `default` is a zero for a value type argument,
    /// but nil when the expression has a target such as `object`, so a conversion to such a
    /// target binds the expression again.
    let SiblingTypedDefaultCoalesces HashSet[SyntaxNode] = HashSet[SyntaxNode]()

    /// Counter used to allocate unique synthetic-local names for general
    /// binder-introduced temporaries. Mutated in place by callers via
    /// (cref:System.Threading.Interlocked.Increment(ref int)).
    var SyntheticLocalCounter int32

    /// Counter used to allocate unique synthetic-local names for captured
    /// `defer` argument values. Mutated in place by callers.
    var DeferArgumentCounter int32

    /// Counter used to allocate unique synthetic-local names for the operands
    /// a `go` statement evaluates on the spawning goroutine. Mutated in place by callers.
    var GoArgumentCounter int32

    /// Counter used to allocate unique synthetic-local names for discarded
    /// `out` argument receivers. Mutated in place by callers.
    var OutDiscardCounter int32

    /// Existing top-level global variables keyed by declaring identifier token for on-demand
    /// SemanticModel rebinding of reused top-level statements (#6178).
    internal var PreexistingTopLevelGlobals Dictionary[SyntaxNode, VariableSymbol]?

    /// Shared global variable symbols reused during SemanticModel replay whose declaration-state
    /// metadata must remain unmutated to preserve base compilation isolation (#6178).
    internal var PreservedTopLevelGlobals HashSet[VariableSymbol]?

    internal func IsPreservedTopLevelGlobal(variable VariableSymbol?) bool -> variable != nil &&
        PreservedTopLevelGlobals is {} preserved &&
        preserved.Contains(variable)

    /// ADR-0122 / issue #1014. Nesting depth of the current `unsafe`
    /// context. Greater than zero inside an `unsafe func`, the body of an
    /// `unsafe class` / `unsafe struct`, or an `unsafe { … }`
    /// block. When in an unsafe context the prefix `*T` type clause binds
    /// to an <em>unmanaged</em> pointer ((cref:Symbols.PointerTypeSymbol),
    /// `ELEMENT_TYPE_PTR`) rather than a managed by-ref
    /// ((cref:Symbols.ByRefTypeSymbol)), and raw-pointer operations
    /// (dereference, indexing, pointer arithmetic, pointer casts) are permitted.
    /// Mutated in place via (cref:PushUnsafeContext).
    var UnsafeDepth int32

    /// Nesting depth while binding base or delegating-constructor arguments.
    /// Instance access is unavailable until the selected constructor has run.
    var ConstructorInitializerDepth int32

    /// Enclosing member declaration (function, constructor, accessor, or deinitializer) being
    /// bound by this binder (#5289), avoiding (cref:SyntaxNode.Parent) walks in closure-effect scans.
    internal var EnclosingMemberDeclaration SyntaxNode?

    /// True when the enclosing type declaration of (cref:EnclosingMemberDeclaration) is `unsafe`.
    internal var EnclosingMemberInUnsafeType bool

    /// Number of `??=` expressions bound so far in this binder (#5289), allowing
    /// narrowing helpers to skip `SyntaxNode.Parent` walks when no `??=` has been bound.
    internal var NullCoalescingAssignmentBindCount int32

    /// Active `try` block `catch ... when` filters enclosing the current binding point (#5289),
    /// eliminating `SyntaxNode.Parent` walks in `CollectCatchFiltersAbove`.
    internal var ActiveTryCatchFilters List[(TryBlock SyntaxNode, Filter ExpressionSyntax)]?

    /// Issue #6150: the last bound value of each argument of a call being bound, by the argument's
    /// value syntax. (cref:CompleteCall) gives a call that failed the arguments it bound, and
    /// forgets them either way. Allocated on the first argument. A (cref:BinderContext) belongs to
    /// one (cref:Binder), and a body bind (parallel or not) has its own binder, so the table is
    /// not shared between threads.
    private var callArguments Dictionary[SyntaxNode, BoundExpression]?

    /// Active call arguments (and their inner `(...)` / `checked(...)` / `ref`/`out` wrappers)
    /// mapped to the argument's value syntax (#6150, #5289), so (cref:RecordCallArgument) avoids
    /// walking (cref:SyntaxNode.Parent) on every expression.
    private var expectedArgumentKeys Dictionary[SyntaxNode, SyntaxNode]?

    /// Active RHS/value expression nodes whose entry narrowing snapshot must be captured on
    /// entering `BindExpression` (#5289), avoiding four `SyntaxNode.Parent` checks per expression.
    private var expectedSnapshotTargets HashSet[SyntaxNode]?

    /// Issue #6189: the callee of each call through a function value being bound, by the call's
    /// syntax, built only when the call fails. (cref:CompleteCall) gives a call that failed its
    /// callee, and forgets it either way.
    private var callCallees Dictionary[CallExpressionSyntax, Func[BoundExpression?]]?

    internal func TrackCompoundRhsEntrySnapshot(target SyntaxNode) bool {
        let targets = expectedSnapshotTargets ?? HashSet[SyntaxNode](ReferenceEqualityComparer.Instance)
        expectedSnapshotTargets = targets
        return targets.Add(target)
    }

    internal func UntrackCompoundRhsEntrySnapshot(target SyntaxNode, tracked bool) {
        if tracked {
            let _ = expectedSnapshotTargets?.Remove(target)
        }
    }

    internal func ShouldCaptureCompoundRhsEntrySnapshot(syntax SyntaxNode) bool ->
    expectedSnapshotTargets is {Count: > 0} targets && targets.Contains(syntax)

    /// Remembers how to build the callee of [`call`](paramref), a call through a function value, so
    /// a call that fails keeps it for the semantic model (#6189). The callee is built only when the
    /// call fails, and must not report diagnostics; the last record of a call wins.
    /// @param call The call.
    /// @param callee Builds the callee's bound load, anchored at the call's identifier, or null.
    internal func RecordCallCallee(call CallExpressionSyntax, callee Func[BoundExpression?]) {
        let table = callCallees ??
            Dictionary[CallExpressionSyntax, Func[BoundExpression?]](ReferenceEqualityComparer.Instance)
        callCallees = table
        table[call] = callee
    }

    /// Forgets the callee recorded for [`call`](paramref) when the binder does not invoke it after
    /// all (#6189).
    /// @param call The call.
    internal func ForgetCallCallee(call CallExpressionSyntax) {
        let _ = callCallees?.Remove(call)
    }

    /// Declares the arguments of a call about to be bound so (cref:RecordCallArgument) matches
    /// them without reading (cref:SyntaxNode.Parent) (#6150, #5289).
    /// @param arguments The call's argument list.
    internal func ExpectCallArguments(arguments SeparatedSyntaxList[ExpressionSyntax]) {
        if arguments.Count == 0 {
            return
        }
        let expected = expectedArgumentKeys ?? Dictionary[SyntaxNode, SyntaxNode](ReferenceEqualityComparer.Instance)
        expectedArgumentKeys = expected
        for argument in arguments {
            let value = ArgumentValue(argument)
            var current ExpressionSyntax? = value
            while current != nil {
                expected[current] = value
                current = UnwrapCallArgumentExpression(current)
            }
        }
    }

    /// Declares the arguments of the call that [`syntax`](paramref) spells, if any.
    /// @param syntax The expression about to be bound.
    internal func ExpectCallSyntax(syntax ExpressionSyntax) {
        var terminal ExpressionSyntax = syntax
        while terminal is AccessorExpressionSyntax accessor {
            terminal = accessor.RightPart
        }
        if terminal is CallExpressionSyntax call {
            ExpectCallArguments(call.Arguments)
        } else if terminal is BaseClassCallExpressionSyntax baseClassCall {
            ExpectCallArguments(baseClassCall.Call.Arguments)
        } else if terminal is BaseInterfaceCallExpressionSyntax baseCall {
            ExpectCallArguments(baseCall.Arguments)
        }
    }

    /// Remembers [`bound`](paramref) when [`syntax`](paramref) is a call argument, so a call that
    /// fails keeps it for the semantic model (#6150). The record is keyed by the argument as the
    /// argument list holds it (inside a named argument), reached from its operand through
    /// parentheses, `checked`/`unchecked` and `ref`/`out`; the last bind of the argument wins, so the argument's own bind
    /// (the address-of, the conditional reference, the inline declaration, the target-typed
    /// function literal) replaces its operand's.
    /// @param syntax The expression the binder bound.
    /// @param bound Its bound node.
    internal func RecordCallArgument(syntax SyntaxNode, bound BoundExpression) {
        if expectedArgumentKeys is not{Count: > 0} expected || !expected.TryGetValue(syntax, out var argument) {
            return
        }
        let table = callArguments ?? Dictionary[SyntaxNode, BoundExpression](ReferenceEqualityComparer.Instance)
        callArguments = table
        table[argument] = bound
    }

    /// Finishes the bind of the call that [`syntax`](paramref) spells, if any: a call, a
    /// `base[I].M(...)` call, or an accessor chain that ends in a call (`a.b.M(x)`). Every call is
    /// bound through the expression of its syntax, so this completes a call whichever path bound
    /// it; (cref:CompleteCall) at a call-binding entry point has already completed it with its
    /// receiver.
    /// @param syntax The expression the binder bound.
    /// @param bound Its bound node.
    internal func CompleteCallSyntax(syntax ExpressionSyntax, bound BoundExpression) {
        if callCallees is not{Count: > 0} &&
            callArguments is not{Count: > 0} &&
            expectedArgumentKeys is not{Count: > 0} {
            return
        }
        var terminal ExpressionSyntax = syntax
        while terminal is AccessorExpressionSyntax accessor {
            terminal = accessor.RightPart
        }
        if terminal is CallExpressionSyntax call {
            CompleteCall(bound, call.Arguments, call: call)
        } else if terminal is BaseClassCallExpressionSyntax baseClassCall {
            CompleteCall(bound, baseClassCall.Call.Arguments, call: baseClassCall.Call)
        } else if terminal is BaseInterfaceCallExpressionSyntax baseCall {
            CompleteCall(bound, baseCall.Arguments)
        }
    }

    /// Gives the error of a call through a function value that did not bind its callee (#6189), and
    /// forgets the callee's record either way.
    private func CompleteCallee(call CallExpressionSyntax, bound BoundExpression) {
        if callCallees is not{} table || !table.Remove(call, out var callee) {
            return
        }
        if BoundErrorExpression.FindFailedCall(bound) is {FailedCallee: nil} error &&
            callee() is {} load &&
            !(load is BoundErrorExpression) {
            // A member load has no anchor of its own; the failed call is not in the tree, so its
            // callee is not anchored later. The read under a conversion or a null assertion (a
            // narrowed read) is anchored at the identifier too; the receiver keeps its own anchor.
            var anchored BoundExpression? = load
            while anchored != nil {
                anchored.AnchorSyntax(call.Identifier)
                anchored = switch anchored {
                    case conversion is BoundConversionExpression: conversion.Expression
                    case assertion is BoundUnaryExpression when assertion
                        .Op
                        .Kind == BoundUnaryOperatorKind.NullAssertion: assertion.Operand
                    default: default(BoundExpression?)
                }
            }
            error.FailedCallee = load
        }
    }

    /// Finishes the bind of a call: when [`bound`](paramref) is the error of a call that did not
    /// bind, it keeps the call's receiver (#6151), the arguments the binder bound (#6150) and the
    /// callee of a call through a function value (#6189), for the semantic model only. The records
    /// are forgotten either way.
    /// @param bound The bound call.
    /// @param arguments The call's argument list.
    /// @param receiver The call's bound receiver, when any.
    /// @param receiverSyntax The receiver's syntax, when the receiver does not carry it.
    /// @param call The call's syntax, whose callee (cref:RecordCallCallee) recorded, when any.
    internal func CompleteCall(
        bound BoundExpression,
        arguments SeparatedSyntaxList[ExpressionSyntax],
        receiver BoundExpression? = nil,
        receiverSyntax SyntaxNode? = nil,
        call CallExpressionSyntax? = nil
    ) {
        if call != nil {
            CompleteUseSiteExpression?(call, bound)
            if callCallees is {Count: > 0} {
                CompleteCallee(call, bound)
            }
        }
        var failed ImmutableArray[BoundExpression].Builder? = nil
        let error = BoundErrorExpression.FindFailedCall(bound)
        if expectedArgumentKeys is {Count: > 0} expected {
            for argument in arguments {
                var current ExpressionSyntax? = ArgumentValue(argument)
                while current != nil {
                    let _ = expected.Remove(current)
                    current = UnwrapCallArgumentExpression(current)
                }
            }
        }
        if callArguments is {Count: > 0} table {
            for argument in arguments {
                if !table.Remove(ArgumentValue(argument), out var argumentBound) {
                    continue
                }
                if error != nil && !object.ReferenceEquals(argumentBound, error) {
                    failed ??= ImmutableArray.CreateBuilder[BoundExpression]()
                    failed.Add(argumentBound)
                }
            }
        }
        if error == nil {
            return
        }
        if failed != nil && error.FailedArguments.IsDefault {
            error.FailedArguments = failed.ToImmutable()
        }
        if error.FailedReceiver == nil && receiver != nil && !(receiver is BoundErrorExpression) {
            error.FailedReceiver = receiver
            error.FailedReceiverSyntax = receiverSyntax
        }
    }

    private func ArgumentValue(argument ExpressionSyntax) ExpressionSyntax -> switch argument {
        case named is NamedArgumentExpressionSyntax: named.Expression
        case namedTuple is NamedTupleElementSyntax: namedTuple.Expression
        default: argument
    }

    private func UnwrapCallArgumentExpression(expression ExpressionSyntax) ExpressionSyntax? -> switch expression {
        case paren is ParenthesizedExpressionSyntax: paren.Expression
        case checkedExpr is CheckedExpressionSyntax: checkedExpr.Expression
        case refArg is RefArgumentExpressionSyntax: refArg.Expression
        default: default(ExpressionSyntax?)
    }

    /// True when the active compilation targets a library (no executable entry point).
    internal var IsLibrary bool

    internal var SourceNullableConstraintDepth int32
    internal let PendingSourceNullableAnnotations List[
        (Location TextLocation, Parameter TypeParameterSymbol, CanonicalParameter TypeParameterSymbol, IsOperator bool)
    ] = List[(TextLocation, TypeParameterSymbol, TypeParameterSymbol, bool)]()
    private let sourceNullableAnnotationErrors HashSet[TypeParameterSymbol] = HashSet[TypeParameterSymbol](
        ReferenceEqualityComparer.Instance
    )

    internal prop SourceNullableAnnotationErrors ImmutableHashSet[TypeParameterSymbol] ->
    ImmutableHashSet.CreateRange[TypeParameterSymbol](
        ReferenceEqualityComparer.Instance,
        sourceNullableAnnotationErrors
    )

    internal func WasSourceNullableAnnotationRejected(parameter TypeParameterSymbol) bool ->
    sourceNullableAnnotationErrors.Contains(parameter) || Services.SourceNullableAnnotationErrors.Contains(parameter)

    internal func BindSourceNullable(type TypeSymbol, location TextLocation, isOperator bool = false) TypeSymbol {
        let nullable = NullableTypeSymbol.Get(type)
        if nullable.UnderlyingType is TypeParameterSymbol parameter {
            if SourceNullableConstraintDepth > 0 {
                PendingSourceNullableAnnotations.Add((location, parameter, parameter, isOperator))
            } else {
                if !ValidateSourceNullable(location, parameter, isOperator) && isOperator {
                    return TypeSymbol.Error
                }
            }
        }
        return nullable
    }

    internal func CompleteSourceNullableConstraints() {
        SourceNullableConstraintDepth--
        if SourceNullableConstraintDepth != 0 {
            return
        }
        for (location, parameter, canonicalParameter, isOperator) in PendingSourceNullableAnnotations {
            ValidateSourceNullable(location, parameter, isOperator, canonicalParameter)
        }
        PendingSourceNullableAnnotations.Clear()
    }

    private func ValidateSourceNullable(
        location TextLocation,
        parameter TypeParameterSymbol,
        isOperator bool = false,
        canonicalParameter TypeParameterSymbol? = nil
    ) bool {
        if !parameter.HasKnownSourceNullableKind {
            if !isOperator || !WasSourceNullableAnnotationRejected(parameter) {
                Diagnostics.ReportNullableTypeParameterRequiresKind(location, parameter.Name)
            }
            if !isOperator {
                sourceNullableAnnotationErrors.Add(canonicalParameter ?? parameter)
            }
            return false
        }
        return true
    }

    internal func ValidateSourceNullableResult(
        type TypeSymbol?,
        location TextLocation,
        inputs IEnumerable[TypeSymbol]? = nil
    ) bool {
        if type == nil {
            return true
        }
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            if nullableUnderlying is TypeParameterSymbol parameter {
                if inputs != nil &&
                    !inputs.Contains(TypeSymbol.Null) &&
                    inputs.Any((input TypeSymbol) -> ContainsNullableParameter(input, parameter)) {
                    return true
                }
                return ValidateSourceNullable(location, parameter, isOperator: true)
            }
            return ValidateSourceNullableResult(
                nullableUnderlying,
                location,
                inputs?.Where((input TypeSymbol) -> input != TypeSymbol.Null).Select(
                    (input TypeSymbol) -> if input.TryGetStatedNullableUnderlying(out var existingUnderlying) {
                        existingUnderlying
                    } else {
                        input
                    }
                )
            )
        }
        if type is not TupleTypeSymbol tuple {
            return true
        }
        for var i = 0; i < tuple.ElementTypes.Length; i++ {
            let ordinal = i
            let elements = inputs
                ?.OfType[TupleTypeSymbol]()
                .Where((input TupleTypeSymbol) -> input.Arity == tuple.Arity)
                .Select((input TupleTypeSymbol) -> input.ElementTypes[ordinal])
            if !ValidateSourceNullableResult(tuple.ElementTypes[i], location, elements) {
                return false
            }
        }
        return true
    }

    private func ContainsNullableParameter(type TypeSymbol, parameter TypeParameterSymbol) bool {
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) &&
            object.ReferenceEquals(nullableUnderlying, parameter) {
            return true
        }
        return TypeSymbol.GetWrappedTypes(type).Any((inner TypeSymbol) -> ContainsNullableParameter(inner, parameter))
    }

    /// Issue #4383: the member-name syntax node currently permitted to decay a
    /// movable fixed-size buffer field (`fixed p *T = buf` or `buf[i]`).
    var AllowedMovableFixedBufferSyntax SyntaxNode?

    /// Issue #4383: the terminal `IndexExpressionSyntax` nodes addressed by an
    /// unsafe address-of expression (`&buf[i]`), where taking the element's address
    /// produces an unpinned pointer value while still allowing ordinary element
    /// indexing inside receiver, condition, or index subexpressions.
    var SuppressedMovableFixedBufferIndexSyntaxes HashSet[IndexExpressionSyntax]?

    /// Issue #5596: binds a struct's deferred field initializers on demand before a composite literal reads them.
    var EnsureStructFieldInitializerBound((StructSymbol?, FieldSymbol?) -> void)?

    private var channelRuntime ChannelRuntimeBinder?
    private var closureAssignedNames HashSet[string]?
    private var nilCompoundClosureWrites HashSet[VariableSymbol]?
    private var closureAssignedNamesComputed bool
    private var pointerEscapedNames HashSet[string]?

    /// Initializes a new instance of the (cref:BinderContext) class.
    /// @param parent The parent (cref:BoundScope) against which
    /// the binder's root scope is created.
    init(parent BoundScope) {
        Services = parent.GetBindingServices()
        Diagnostics = DiagnosticBag()
        ScopeFrames = Stack[VariableSymbol]()
        AsyncLetCells = Stack[List[AsyncLetVariableSymbol]]()
        ScopeContexts = Stack[VariableSymbol]()
        LoopStack = Stack[(LabelName string?, BreakLabel BoundLabel, ContinueLabel BoundLabel?)]()
        UsedBreakLabels = HashSet[BoundLabel]()
        UserLabels = Dictionary[string, BoundLabel]()
        DefinedUserLabels = HashSet[string]()
        UnresolvedGotoLabels = Dictionary[string, TextLocation]()
        UserLabelBlockRegions = Dictionary[string, ImmutableArray[SyntaxNode]](StringComparer.Ordinal)
        UserGotoBlockRegions = List[
            (LabelName string, Location TextLocation, SourceRegions ImmutableArray[SyntaxNode])
        ]()
        NarrowingFlow = NarrowingFlow()
        NarrowedVariables = NarrowingFrameStack()
        NonNullByRefVariables = HashSet[VariableSymbol]()
        PendingPatternVariableLeaks = Dictionary[BoundIfStatement, ImmutableArray[LocalVariableSymbol]]()
        PatternVariableNames = HashSet[string](StringComparer.Ordinal)
        InitialScope = BoundScope(parent)
        RootScope = InitialScope
    }

    /// Gets the services of the binding pass this context's binder belongs to (issue #5140):
    /// the state keyed by the reference set, imports and referencing file that every body's
    /// binder shares.
    prop Services BindingServices {
        get;
    }

    /// Gets the diagnostics bag for the binder this context backs.
    prop Diagnostics DiagnosticBag {
        get;
    }

    /// Gets the lowering of channel operations onto the `Gsharp.Runtime.Channels`
    /// runtime (ADR-0174 D1), resolved once per binder against the compilation's reference set.
    prop ChannelRuntime ChannelRuntimeBinder -> (
        if channelRuntime == nil { (channelRuntime = ChannelRuntimeBinder(References)) } else { channelRuntime }
    )!!

    /// Gets the hidden `ScopeFrame` locals of the enclosing (ADR-0174 D5/D6)
    /// `scope` blocks, innermost on top. A `go` statement reports to
    /// the top frame; an empty stack means the runtime's free sink.
    prop ScopeFrames Stack[VariableSymbol] {
        get;
    }

    /// Gets the `async let` bindings declared directly in each enclosing
    /// `scope` block (ADR-0174 D15), innermost on top. The block's cleanup
    /// cancels and joins every one that was never awaited, and GS0559 names
    /// them.
    prop AsyncLetCells Stack[List[AsyncLetVariableSymbol]] {
        get;
    }

    /// Gets the implicit `ctx` local of each enclosing `scope` block
    /// (ADR-0174 D7), innermost on top. A channel operation binds against the
    /// innermost one, so cancelling the block unblocks operations parked inside
    /// it; outside every scope the operations run under `Context.None`.
    prop ScopeContexts Stack[VariableSymbol] {
        get;
    }

    /// Gets the binder's initial scope. Unlike (cref:RootScope), this
    /// remains stable while nested statement binding pushes child scopes.
    prop InitialScope BoundScope {
        get;
    }

    /// Gets the reference resolver associated with the binder's scope chain.
    /// Provided as a first-class accessor so downstream extracted components
    /// don't need to reach through (cref:RootScope).
    prop References ReferenceResolver -> RootScope.References!!

    internal func CanAccessInternalMembers(assembly Assembly?) bool -> RootScope.CanAccessInternalMembers(assembly)

    internal func TryResolveType(fullName string, @NotNullWhen(true) out type Type?) bool -> RootScope.TryResolveType(
        fullName,
        out type
    )

    internal func TryCreateSemanticAggregate(
        type Type?,
        @NotNullWhen(true) out aggregate StructSymbol?
    ) bool -> RootScope.TryCreateSemanticAggregate(type, out aggregate)

    internal func NormalizeSemanticAggregate(
        type TypeSymbol,
        clrType Type?
    ) TypeSymbol -> RootScope.NormalizeSemanticAggregate(type, clrType)

    internal prop ClrTypeProjector Func[Type, Type] -> RootScope.ClrTypeProjector

    internal func CreateImportedClassSymbol(
        type Type,
        declaration ExpressionSyntax?,
        symbolicReceiver ImportedTypeSymbol? = nil,
        constructedReceiver ImportedTypeSymbol? = nil
    ) ImportedClassSymbol -> RootScope.CreateImportedClassSymbol(
        type,
        declaration,
        symbolicReceiver,
        constructedReceiver
    )

    /// Gets a value indicating whether binding is currently inside an
    /// `unsafe` context (ADR-0122 / issue #1014). When true the prefix
    /// `*T` type clause binds to an unmanaged pointer
    /// ((cref:Symbols.PointerTypeSymbol)) and raw-pointer operations are
    /// permitted.
    prop InUnsafeContext bool -> UnsafeDepth > 0

    /// Gets a value indicating whether constructor-initializer arguments are being bound.
    prop InConstructorInitializer bool -> ConstructorInitializerDepth > 0

    /// Gets a value indicating whether the current `checked`/`unchecked`
    /// arithmetic context is checked (issue #1881): `true` inside
    /// a `checked(...)` expression or a `checked { }` statement,
    /// `false` inside `unchecked(...)`/`unchecked { }` or when no
    /// such context has been entered (the C# project default is unchecked).
    /// Innermost context wins — (cref:PushCheckedContext) saves and
    /// restores the previous value, so nesting `checked { unchecked { … } }`
    /// resolves correctly. Only observed by the Sum/Difference/Product binary
    /// operator and by narrowing numeric conversions.
    prop IsCheckedContext bool {
        get;
        private set;
    }

    /// Gets a value indicating whether an explicit `unchecked(...)` expression or `unchecked { }`
    /// statement is the innermost overflow context. The default context is also unchecked, but this
    /// value is `false` there. A constant floating-point to integer conversion that is out of range
    /// is an error (GS0635) unless this value is `true` (#5767, ADR-0219).
    prop IsUncheckedContext bool {
        get;
        private set;
    }

    /// Gets or sets the scope the binder currently operates against. Starts
    /// at the binder's root scope; mutated during nested-scope push/pop by
    /// statement, expression, and lambda binding helpers — so a writable
    /// accessor is required.
    prop RootScope BoundScope

    /// Gets the stack of (label-name, break-label, continue-label) tuples
    /// maintained for loop bodies during binding. The `LabelName`
    /// element is `null` for unlabeled loops; ADR-0070
    /// labeled `break` / `continue` resolve their target by
    /// scanning this stack for a matching label name.
    /// @remarks Issue #3501 A3: a `switch` statement also pushes a frame so an
    /// unlabeled `break` in an arm exits the switch (C#/Go alignment).
    /// A switch frame has a `null` `ContinueLabel` and
    /// a `null` `LabelName` — `continue` binding
    /// skips such frames to reach the enclosing loop.
    prop LoopStack Stack[(LabelName string?, BreakLabel BoundLabel, ContinueLabel BoundLabel?)] {
        get;
    }

    /// Gets the set of break labels that were actually targeted by a bound
    /// `break` statement (issue #3501 A3) — a switch appends its
    /// break-label statement only when someone jumped to it, so exhaustive
    /// all-paths-return switches keep their exit shape.
    prop UsedBreakLabels HashSet[BoundLabel] {
        get;
    }

    /// Gets or sets the label a legal `fallthrough` in the CURRENT
    /// switch arm jumps to — the next arm's body-entry label (issue #3501
    /// A3). `null` when the current arm cannot fall through
    /// (final arm, or no fallthrough present). Set by
    /// `BindSwitchStatement` per arm; cleared by lambda nested frames.
    prop CurrentFallthroughTarget BoundLabel?

    /// Gets or sets the one syntax node in the current switch arm where a
    /// `fallthrough` is legal — the arm body's LAST statement (issue
    /// #3501 A3). Any other `fallthrough` reports GS0168.
    prop CurrentFallthroughAnchor StatementSyntax?

    /// Gets the enclosing function's user-defined `goto` labels
    /// (issue #1884): a label placed on any non-loop statement, keyed by
    /// name. Populated by a pre-pass over the function body before any
    /// statement is bound, so a `goto` may target a label declared
    /// later in the same function (forward reference). Fresh per function/
    /// lambda/local-function — matches ADR-0070's "label namespace is local
    /// to the enclosing function" rule.
    prop UserLabels Dictionary[string, BoundLabel] {
        get;
    }

    /// Gets the set of user-defined `goto` label names (issue #1884)
    /// that have already been declared via a `label: statement` in this
    /// function. Used to detect a duplicate label declaration (GS0470).
    prop DefinedUserLabels HashSet[string] {
        get;
    }

    /// Gets the user-defined `goto` label names (issue #1884) that have
    /// been referenced by a `goto` but not yet declared, keyed to the
    /// location of the first such reference. Checked once the enclosing
    /// function finishes binding (`StatementBinder.FinalizeUserLabels`);
    /// any name still present is an undefined label (GS0469).
    prop UnresolvedGotoLabels Dictionary[string, TextLocation] {
        get;
    }

    /// Issue #5588: the enclosing block-expression regions of each user-defined
    /// `goto` label in the current function or lambda frame.
    prop UserLabelBlockRegions Dictionary[string, ImmutableArray[SyntaxNode]] {
        get;
    }

    /// Issue #5588: the enclosing block-expression regions at each `goto`
    /// statement in the current function or lambda frame.
    prop UserGotoBlockRegions List[
        (LabelName string, Location TextLocation, SourceRegions ImmutableArray[SyntaxNode])
    ] {
        get;
    }

    /// Gets the per-body flow state for pending forward `goto` jumps (ADR-0208 section 7, ADR-0213 section 11).
    prop NarrowingFlow NarrowingFlow {
        get;
    }

    /// Issue #5578: the variables and parameters that the first pass of a retried return value declared, keyed by
    /// declaring syntax, so the second pass reuses the same symbols when a cached function literal captures them.
    internal var RetriedValueVariables Dictionary[SyntaxNode, VariableSymbol]?

    /// Issue #5578: the type-parameter lists and local-function symbols bound during the first pass of a retried
    /// return value, so the second pass reuses the same symbols when a cached function literal references them.
    internal var RetriedTypeParameters Dictionary[TypeParameterListSyntax, ImmutableArray[TypeParameterSymbol]]?
    internal var RetriedLocalFunctions Dictionary[VariableDeclarationSyntax, FunctionSymbol]?

    /// Issue #5578: the function literals bound during the first pass of a retried return value, keyed by syntax
    /// and target signature, so the second pass reuses them without binding their bodies a second time.
    internal var RetriedFunctionLiterals Dictionary[
        LambdaBinder.RetriedFunctionLiteralKey,
        LambdaBinder.RetriedFunctionLiteralEntry
    ]?

    /// Issue #5578 / #6805: starts the caches that let each function literal bind once per target, when no
    /// enclosing bind has started them.
    /// @returns Whether this call started the caches; pass it to (cref:EndRetriedBindingCaches).
    internal func BeginRetriedBindingCaches() bool {
        if RetriedFunctionLiterals != nil {
            return false
        }
        RetriedValueVariables = Dictionary[SyntaxNode, VariableSymbol](ReferenceEqualityComparer.Instance)
        RetriedTypeParameters = Dictionary[TypeParameterListSyntax, ImmutableArray[TypeParameterSymbol]](
            ReferenceEqualityComparer.Instance
        )
        RetriedLocalFunctions = Dictionary[VariableDeclarationSyntax, FunctionSymbol](
            ReferenceEqualityComparer.Instance
        )
        RetriedFunctionLiterals = Dictionary[
            LambdaBinder.RetriedFunctionLiteralKey,
            LambdaBinder.RetriedFunctionLiteralEntry
        ]()
        return true
    }

    internal func BeginCallLiteralCache(syntax CallExpressionSyntax) bool ->
    RetriedFunctionLiterals == nil &&
        syntax.Arguments.Any(
            (argument ExpressionSyntax) ->
            OverloadResolver.GetLambdaArgumentSyntax(OverloadResolver.UnwrapNamedArgumentValue(argument)) != nil
        ) &&
        BeginRetriedBindingCaches()

    /// Issue #5578 / #6805: ends the caches that (cref:BeginRetriedBindingCaches) started.
    /// @param started The result of (cref:BeginRetriedBindingCaches).
    internal func EndRetriedBindingCaches(started bool) {
        if started {
            RetriedValueVariables = nil
            RetriedTypeParameters = nil
            RetriedLocalFunctions = nil
            RetriedFunctionLiterals = nil
        }
    }

    internal func IsolateRetriedFunctionLiterals() Dictionary[
        LambdaBinder.RetriedFunctionLiteralKey,
        LambdaBinder.RetriedFunctionLiteralEntry
    ]? {
        let saved = RetriedFunctionLiterals
        if saved != nil {
            RetriedFunctionLiterals = Dictionary[
                LambdaBinder.RetriedFunctionLiteralKey,
                LambdaBinder.RetriedFunctionLiteralEntry
            ]()
        }
        return saved
    }

    internal func RestoreRetriedFunctionLiterals(
        saved Dictionary[LambdaBinder.RetriedFunctionLiteralKey, LambdaBinder.RetriedFunctionLiteralEntry]?
    ) {
        RetriedFunctionLiterals = saved
    }

    private let retriedBindingUndo List[Action] = List[Action]()
    private var retriedBindingTransactionDepth int32

    internal func SetRetriedBinding[K, V](cache Dictionary[K, V], key K, value V) {
        if retriedBindingTransactionDepth > 0 {
            let existed = cache.TryGetValue(key, out var previous)
            retriedBindingUndo.Add(
                func() void {
                    if existed {
                        cache[key] = previous
                    } else {
                        cache.Remove(key)
                    }
                }
            )
        }
        cache[key] = value
    }

    internal func BeginRetriedBindingsTransaction() RetriedBindingsTransaction {
        retriedBindingTransactionDepth++
        return RetriedBindingsTransaction(this, retriedBindingUndo.Count)
    }

    private func FinishRetriedBindingsTransaction(mark int32, rollback bool) {
        if rollback {
            for var index = retriedBindingUndo.Count - 1; index >= mark; index-- {
                retriedBindingUndo[index].Invoke()
            }
            retriedBindingUndo.RemoveRange(mark, retriedBindingUndo.Count - mark)
        }
        // Keep committed inner writes available to an enclosing rollback.
        retriedBindingTransactionDepth--
        if retriedBindingTransactionDepth == 0 {
            retriedBindingUndo.Clear()
        }
    }

    internal sealed class RetriedBindingsTransaction : IDisposable {
        private let owner BinderContext
        private let mark int32
        private var finished bool

        init(owner BinderContext, mark int32) {
            this.owner = owner
            this.mark = mark
        }

        func Commit() {
            Finish(rollback: false)
        }

        func Dispose() {
            Finish(rollback: true)
        }

        private func Finish(rollback bool) {
            if !finished {
                owner.FinishRetriedBindingsTransaction(mark, rollback)
                finished = true
            }
        }
    }

    /// Gets or sets a value indicating whether the current function, lambda, or
    /// local-function body contains a user `goto` statement or non-loop `label:`
    /// declaration, computed syntactically once before that body binds (see
    /// (cref:StatementBinder.ContainsUserGotoOrLabel)). Consulted by
    /// (cref:StatementBinder.ApplyEarlyExitPatternVariables) (ADR-0166, ADR-0213
    /// §23 Q4), (cref:StatementBinder.EnterBackwardJumpSpanIfFirstStatement)
    /// (ADR-0213 §15), and (cref:StatementBinder.RecordLoopExitFacts) (ADR-0213
    /// §20b). Recomputed by `LambdaBinder.EnterNestedFrame` and restored by
    /// `LambdaBinder.RestoreNestedFrame`.
    prop FunctionContainsUserGotoOrLabel bool

    /// Gets the stack of per-scope variable-narrowing tables used by pattern
    /// matching and flow analysis. Each entry maps a variable to its narrowed
    /// type within the corresponding scope.
    prop NarrowedVariables NarrowingFrameStack {
        get;
    }

    /// Issue #4454: nullable-declared locals whose current value is proven non-null
    /// from their declaration initializer or a non-null `out`/`ref` call.
    prop NonNullByRefVariables HashSet[VariableSymbol] {
        get;
    }

    internal func HasNonNullByRefValue(variable VariableSymbol) bool {
        if NarrowedVariables.Query(AccessPath.ForVariable(variable)) is {} narrowed &&
            narrowed.ReferenceNullability == ReferenceNullabilityKind.NotNull {
            return true
        }
        return NonNullByRefVariables.Contains(variable)
    }

    /// Wraps [`frame`](paramref) in a narrowing frame and pushes
    /// it. Pop it with (cref:EndNarrowingProof). Use the returned frame for later writes:
    /// a write to the dictionary itself is not seen by the stack.
    func PushNarrowingFrame(frame Dictionary[AccessPath, TypeSymbol]) NarrowingFrame {
        let pushed = NarrowingFrame(frame)
        NarrowedVariables.Add(pushed)
        return pushed
    }

    /// Gets the narrowing facts that hold now, as a value (ADR-0208 section 7).
    /// @remarks Scope writes maintain the immutable state consumed by queries and exit joins.
    internal prop Narrowing NarrowingState -> NarrowedVariables.State

    /// Gets the ADR-0166 side-table that parks the pattern variables an
    /// `if`-statement leaks into the statements that follow it, keyed by
    /// the resulting (cref:BoundIfStatement). `BindIfStatement`
    /// records the condition's when-false variables when the then-branch ends
    /// in an unconditional exit (and the when-true variables when the else-
    /// branch does); `BindBlockStatements` declares them into the enclosing
    /// block scope alongside the facts proved by the normal exit join.
    prop PendingPatternVariableLeaks Dictionary[BoundIfStatement, ImmutableArray[LocalVariableSymbol]] {
        get;
    }

    /// Gets the names of every ADR-0166 pattern variable bound in this binder's
    /// body. An unresolved name that matches one is reported as a pattern
    /// variable read outside the region its match dominates (GS0532) rather
    /// than as an unknown variable.
    prop PatternVariableNames HashSet[string] {
        get;
    }

    /// Gets or sets the type-parameter dictionary in scope while binding a
    /// generic function body. Indexed by type-parameter name. `null` when
    /// no generic context is active.
    prop CurrentTypeParameters Dictionary[string, TypeParameterSymbol]?

    /// Gets or sets the user type whose declaration body is currently being
    /// bound. Member bodies normally carry this through their
    /// (cref:FunctionSymbol), while member signatures need this ambient
    /// context before their function symbol exists.
    prop CurrentContainingType TypeSymbol?

    func CanUseSpanAlias(
        $scope BoundScope,
        identifier SyntaxToken,
        currentFunction FunctionSymbol?,
        expression bool = false
    ) bool ->
    identifier.Text == "span" && CanUseIntrinsicAlias($scope, identifier, currentFunction, expression)

    func CanUseNativeBufferAlias(
        $scope BoundScope,
        identifier SyntaxToken,
        currentFunction FunctionSymbol?,
        expression bool = false
    ) bool -> (identifier.Text is "slice" or "array") &&
        CanUseIntrinsicAlias($scope, identifier, currentFunction, expression)

    func CanUseIntrinsicAlias(
        $scope BoundScope,
        identifier SyntaxToken,
        currentFunction FunctionSymbol?,
        expression bool = false
    ) bool {
        if CurrentTypeParameters?.ContainsKey(identifier.ValueText) ?? false {
            return false
        }
        if TryLookupSourceType($scope, identifier.ValueText, -1, currentFunction, out _, out var ambiguous) ||
            ambiguous ||
            $scope.HasImportedTypeName(identifier.ValueText) {
            return false
        }
        return !expression || !HasValueName($scope, identifier.ValueText)
    }

    func HasValueName($scope BoundScope, name string) bool -> $scope.TryLookupSymbol(name) != nil ||
        !$scope.TryLookupFunctions(name).IsDefaultOrEmpty ||
        GetStaticImportTypes().Any((type StructSymbol) -> ImportedTypeExposesStaticMember(type, name)) ||
        $scope.EnumerateStaticImportClrTypes().Any((type Type) -> ClrTypeExposesStaticMember(type, name)) ||
        SubmissionBinding.HasMember($scope, name)

    /// Resolves a source type at the current binding site. Lexically visible
    /// nested types on the containing type or an accessible base type are
    /// considered before the compilation-wide simple-name table.
    /// @param scope The current bound scope.
    /// @param name The requested simple type name.
    /// @param preferredArity The exact requested arity, or -1 when unspecified.
    /// @param currentFunction The function currently being bound, if any.
    /// @param type The resolved source type.
    /// @param ambiguousAcrossImportedPackages Whether global source lookup was ambiguous across imported
    /// packages.
    /// @returns Whether a source type was found.
    func TryLookupSourceType(
        $scope BoundScope,
        name string,
        preferredArity int32,
        currentFunction FunctionSymbol?,
        @NotNullWhen(true) out type TypeSymbol?,
        out ambiguousAcrossImportedPackages bool,
        allowUnclosedEnclosingTypeParameters bool = false
    ) bool {
        let currentContainingType TypeSymbol? = CurrentContainingType ??
            currentFunction?.ReceiverType ??
            currentFunction?.StaticOwnerType ??
            currentFunction?.LexicalEnclosingType
        if currentContainingType != nil &&
            $scope.TryLookupLexicalNestedTypeAlias(currentContainingType, name, preferredArity, out type) &&
            (allowUnclosedEnclosingTypeParameters || !HasUnclosedEnclosingTypeParameters(type, currentFunction)) {
            ambiguousAcrossImportedPackages = false
            return true
        }
        var foundSource = $scope.TryLookupTypeAlias(name, preferredArity, out type, out ambiguousAcrossImportedPackages)
        if foundSource &&
            type is {} sourceType &&
            ImportedTypeOverridesSourceType(
                $scope,
                name,
                sourceType,
                preferredArity,
                currentFunction,
                importedType: nil
            ) &&
            $scope.TryResolveExplicitSourceTypeAlias(name, preferredArity, out var aliasedSourceType) &&
            (
                allowUnclosedEnclosingTypeParameters ||
                    !HasUnclosedEnclosingTypeParameters(aliasedSourceType, currentFunction)
            ) {
            type = aliasedSourceType
            ambiguousAcrossImportedPackages = false
            return true
        }
        if !allowUnclosedEnclosingTypeParameters &&
            foundSource &&
            HasUnclosedEnclosingTypeParameters(type, currentFunction) {
            type = nil
            foundSource = false
        }
        if foundSource || ambiguousAcrossImportedPackages {
            return foundSource
        }
        if !$scope.TryResolveExplicitSourceTypeAlias(name, preferredArity, out type) {
            return false
        }
        if !allowUnclosedEnclosingTypeParameters && HasUnclosedEnclosingTypeParameters(type, currentFunction) {
            type = nil
            return false
        }
        return true
    }

    internal func HasUnclosedEnclosingTypeParameters(type TypeSymbol?, currentFunction FunctionSymbol?) bool {
        if type == nil {
            return false
        }
        let enclosingParams = StructSymbol.CollectEnclosingTypeParameters(type)
        if enclosingParams.IsDefaultOrEmpty {
            return false
        }
        let currentContainingType TypeSymbol? = CurrentContainingType ??
            currentFunction?.ReceiverType ??
            currentFunction?.StaticOwnerType ??
            currentFunction?.LexicalEnclosingType
        let suppliedEnclosingArgs = switch type {
            case s is StructSymbol: s.EnclosingTypeArguments
            case e is EnumSymbol: e.EnclosingTypeArguments
            case i is InterfaceSymbol: i.EnclosingTypeArguments
            default: ImmutableArray[TypeSymbol].Empty
        }
        if !suppliedEnclosingArgs.IsDefaultOrEmpty && suppliedEnclosingArgs.Length == enclosingParams.Length {
            let referencedTypeParameters = List[TypeParameterSymbol]()
            for arg in suppliedEnclosingArgs {
                TypeSymbol.CollectReferencedTypeParameters(arg, referencedTypeParameters, nil)
            }
            for tp in referencedTypeParameters {
                if !IsTypeParameterInScope(tp, currentContainingType) {
                    return true
                }
            }
            return false
        }
        for tp in enclosingParams {
            if !IsTypeParameterInScope(tp, currentContainingType) {
                return true
            }
        }
        return false
    }

    internal func HasUnclosedOwnTypeParameters(
        ifaceDef InterfaceSymbol,
        suppliedOwnArgs ImmutableArray[TypeSymbol],
        currentFunction FunctionSymbol?
    ) bool {
        let ownParams = (ifaceDef.Definition ?? ifaceDef).DeclaredTypeParameters
        if ownParams.IsDefaultOrEmpty {
            return !suppliedOwnArgs.IsDefaultOrEmpty
        }
        let currentContainingType TypeSymbol? = CurrentContainingType ??
            currentFunction?.ReceiverType ??
            currentFunction?.StaticOwnerType ??
            currentFunction?.LexicalEnclosingType
        if !suppliedOwnArgs.IsDefaultOrEmpty {
            if suppliedOwnArgs.Length != ownParams.Length {
                return true
            }
            let referencedTypeParameters = List[TypeParameterSymbol]()
            for arg in suppliedOwnArgs {
                TypeSymbol.CollectReferencedTypeParameters(arg, referencedTypeParameters, nil)
            }
            for tp in referencedTypeParameters {
                if !IsTypeParameterInScope(tp, currentContainingType) {
                    return true
                }
            }
            return false
        }
        for tp in ownParams {
            if !IsTypeParameterInScope(tp, currentContainingType) {
                return true
            }
        }
        return false
    }

    internal func ContainsOutOfScopeTypeParameter(type TypeSymbol?, currentFunction FunctionSymbol?) bool {
        if type == nil || !TypeSymbol.ContainsTypeParameter(type) {
            return false
        }
        let currentContainingType TypeSymbol? = CurrentContainingType ??
            currentFunction?.ReceiverType ??
            currentFunction?.StaticOwnerType ??
            currentFunction?.LexicalEnclosingType
        let referenced = List[TypeParameterSymbol]()
        TypeSymbol.CollectReferencedTypeParameters(type, referenced, nil)
        for tp in referenced {
            if !IsTypeParameterInScope(tp, currentContainingType) {
                return true
            }
        }
        return false
    }

    private func IsTypeParameterInScope(typeParameter TypeParameterSymbol, containingType TypeSymbol?) bool {
        if CurrentTypeParameters != nil &&
            CurrentTypeParameters!!.TryGetValue(typeParameter.Name, out var inScopeTp) &&
            object.ReferenceEquals(inScopeTp, typeParameter) {
            return true
        }
        return IsEnclosingTypeParameterOf(typeParameter, containingType)
    }

    private func IsEnclosingTypeParameterOf(typeParameter TypeParameterSymbol, containingType TypeSymbol?) bool {
        for var current TypeSymbol? = containingType; current != nil; current = switch current {
            case s is StructSymbol: (s.Definition ?? s).ContainingType
            case e is EnumSymbol: (e.Definition ?? e).ContainingType
            case i is InterfaceSymbol: (i.Definition ?? i).ContainingType
            case d is DelegateTypeSymbol: (d.Definition ?? d).ContainingType
            default: default(TypeSymbol?)
        } {
            let ownParams = switch current {
                case s is StructSymbol: (s.Definition ?? s).DeclaredTypeParameters
                case i is InterfaceSymbol: (i.Definition ?? i).TypeParameters
                case d is DelegateTypeSymbol: (d.Definition ?? d).TypeParameters
                default: ImmutableArray[TypeParameterSymbol].Empty
            }
            for candidate in ownParams {
                if object.ReferenceEquals(candidate, typeParameter) {
                    return true
                }
            }
        }
        return false
    }

    /// Returns whether an imported type should override a same-named source
    /// type at the current binding site.
    /// @param scope The current bound scope.
    /// @param importedName The imported name used at the binding site.
    /// @param sourceType The source type found by simple-name lookup.
    /// @param requestedArity The exact requested arity, or -1 when no arity was specified.
    /// @param currentFunction The function currently being bound, if any.
    /// @param importedType The resolved CLR import target, if any.
    /// @returns `true` when an explicit alias exists, or the resolved
    /// CLR target is top-level, and the source fallback has the wrong requested
    /// arity or is nested outside its lexical/accessibility scope.
    func ImportedTypeOverridesSourceType(
        $scope BoundScope,
        importedName string,
        sourceType TypeSymbol,
        requestedArity int32,
        currentFunction FunctionSymbol?,
        importedType Type?
    ) bool {
        let ContainingType = func(type TypeSymbol?) TypeSymbol? {
            return switch type {
                case s is StructSymbol: s.ContainingType
                case e is EnumSymbol: e.ContainingType
                case i is InterfaceSymbol: i.ContainingType
                case d is DelegateTypeSymbol: d.ContainingType
                default: default(TypeSymbol?)
            }
        }
        let Definition = func(type TypeSymbol) TypeSymbol {
            return switch type {
                case s is StructSymbol: cast[TypeSymbol](s.Definition!!)
                case e is EnumSymbol: cast[TypeSymbol](e.Definition!!)
                case i is InterfaceSymbol: cast[TypeSymbol](i.Definition!!)
                case d is DelegateTypeSymbol: cast[TypeSymbol](d.Definition ?? d)
                default: type
            }
        }
        let TypeAccessibility = func(type TypeSymbol) Accessibility {
            return switch type {
                case s is StructSymbol: s.Accessibility
                case e is EnumSymbol: e.Accessibility
                case i is InterfaceSymbol: i.Accessibility
                case d is DelegateTypeSymbol: d.Accessibility
                default: Accessibility.Private
            }
        }
        let Arity = func(type TypeSymbol) int32 {
            return switch type {
                case s is StructSymbol when s.IsGenericDefinition: s.TypeParameters.Length
                case i is InterfaceSymbol when i.IsGenericDefinition: i.TypeParameters.Length
                case d is DelegateTypeSymbol when d.IsGenericDefinition: d.TypeParameters.Length
                default: 0
            }
        }
        let explicitAlias = $scope.TryLookupImport(importedName, out var import_) && import_.IsAlias
        if !explicitAlias && !(importedType != nil && importedType.IsNested == false) {
            return false
        }
        if requestedArity >= 0 && Arity(sourceType) != requestedArity {
            return true
        }
        let sourceContainer TypeSymbol? = ContainingType(sourceType)
        if sourceContainer == nil {
            return false
        }
        let currentContainer = CurrentContainingType ??
            currentFunction?.ReceiverType ??
            currentFunction?.StaticOwnerType ??
            currentFunction?.LexicalEnclosingType
        for var current TypeSymbol? = currentContainer; current != nil; current = ContainingType(current) {
            if object.ReferenceEquals(Definition(current), Definition(sourceContainer)) {
                return false
            }
            if current is not StructSymbol currentStruct || sourceContainer is not StructSymbol sourceStruct {
                continue
            }
            // Issue #4164: this used to walk `.BaseClass` directly with no
            // cycle guard, reached from TryLookupSourceType — the same
            // declaration-time type-clause lookup entry point implicated in
            // #4164's traced hang — before the post-bind cycle detector
            // (#973) has run. `currentStruct.GetHierarchy()` is the single
            // guarded walk (fixed by #4162); skip the first entry
            // (`currentStruct` itself) to match this loop's original
            // `currentStruct.BaseClass` starting point.
            let baseChain = currentStruct.GetHierarchy()
            for var level = 1; level < baseChain.Count; level++ {
                let baseType = baseChain[level]
                if object.ReferenceEquals(Definition(baseType), Definition(sourceStruct)) &&
                    AccessibilityChecker.IsAccessibleFromType(
                        TypeAccessibility(sourceType),
                        sourceStruct,
                        currentStruct
                    ) {
                    return false
                }
            }
        }
        return true
    }

    /// Gets whether the lexical binding context has family access to [`declaringType`](paramref) (#6289).
    /// @param declaringType The CLR type declaring a protected nested type or member.
    /// @param currentFunction The currently bound function, or `null` in declaration/signature position.
    /// @returns `true` when an enclosing source class derives from [`declaringType`](paramref).
    internal func HasClrFamilyAccess(declaringType Type?, currentFunction FunctionSymbol?) bool {
        if declaringType == nil ||
            (currentFunction != nil && AccessibilityChecker.NormalizeAccessContext(currentFunction) == nil) {
            return false
        }
        let declaringDefinition = if declaringType.IsGenericType {
            declaringType.GetGenericTypeDefinition()
        } else {
            declaringType
        }
        let start TypeSymbol? = if currentFunction != nil {
            currentFunction.ReceiverType ?? currentFunction.StaticOwnerType ?? currentFunction.LexicalEnclosingType
        } else {
            CurrentContainingType
        }
        for var type TypeSymbol? = start; type != nil; type = type!!.ContainingType {
            if type is not StructSymbol{IsClass: true} enclosingClass {
                continue
            }
            if MemberLookupHandleQueries.IsImportedBaseDerivedFromReflectionType(
                TypeMemberModel.GetNearestImportedBase(enclosingClass),
                declaringType,
                declaringDefinition
            ) {
                return true
            }
        }
        return false
    }

    /// Issue #1201: resolves the compilation's non-alias type imports
    /// (`import Ns.Type`) to the user-defined (cref:StructSymbol)s
    /// whose `shared` (static) members are thereby brought into scope for
    /// unqualified reference — the G# equivalent of C#'s `using static`.
    /// A plain namespace import (`import Ns`) names no type and contributes
    /// nothing; an alias import (`import x = Ns.Type`) is a type alias, not
    /// a static import, and is likewise excluded (mirroring C#, where
    /// `using X = T;` does not hoist members). Same-compilation user types
    /// only; imported CLR static classes are out of scope (see ADR-0134).
    /// @returns The distinct imported static-import types, in import order. Empty when none apply.
    func GetStaticImportTypes() ImmutableArray[StructSymbol] {
        // Issue #1201: whether the fully-qualified import `target` names the user
        // type `s` — its package-qualified name (`PackageName.Name`), or its bare
        // simple name for a default-package type imported as `import TypeName`.
        let ImportTargetNamesType = func(target string, s StructSymbol) bool {
            if string.IsNullOrEmpty(target) || string.IsNullOrEmpty(s.Name) {
                return false
            }
            let pkg = s.PackageName
            let fq = if string.IsNullOrEmpty(pkg) || string.Equals(pkg, "Default", StringComparison.Ordinal) {
                s.Name
            } else {
                pkg + "." + s.Name
            }
            if string.Equals(fq, target, StringComparison.Ordinal) {
                return true
            }
            // A bare `import TypeName` (no dotted prefix) names a default-package type.
            return target.IndexOf('.') < 0 && string.Equals(s.Name, target, StringComparison.Ordinal)
        }
        let imports = RootScope.GetDeclaredImports()
        let structs = RootScope.GetDeclaredStructs()
        let services = Services
        if services.HasCachedStaticImportTypes &&
            services.CachedStaticImportImports.SequenceEqual(imports) &&
            services.CachedStaticImportStructs.Equals(structs) &&
            object.ReferenceEquals(
                services.CachedStaticImportSyntaxTree,
                RootScope.GetCurrentReferencingSyntaxTreeForCache()
            ) {
            return services.CachedStaticImportTypes
        }
        var builder ImmutableArray[StructSymbol].Builder? = nil
        var seen HashSet[StructSymbol]? = nil
        for imp in imports {
            // A compiler-synthesized (implicit `import System`) import always
            // names a namespace, and an alias import is a type alias rather than
            // a static import — neither hoists members.
            if imp.IsImplicit || imp.IsAlias {
                continue
            }
            for s in structs {
                if !ImportTargetNamesType(imp.Target, s) {
                    continue
                }
                seen ??= HashSet[StructSymbol]()
                if seen.Add(s) {
                    (
                        (
                            if builder == nil {
                                (builder = ImmutableArray.CreateBuilder[StructSymbol]())
                            } else {
                                builder
                            }
                        )!!
                    ).Add(s)
                }
                break
            }
        }
        let result = builder?.ToImmutable() ?? ImmutableArray[StructSymbol].Empty
        services.CachedStaticImportTypes = result
        services.HasCachedStaticImportTypes = true
        services.CachedStaticImportImports = imports
        services.CachedStaticImportStructs = structs
        services.CachedStaticImportSyntaxTree = RootScope.GetCurrentReferencingSyntaxTreeForCache()
        return result
    }

    /// ADR-0122 / issue #1014. Enters an `unsafe` context for the lifetime
    /// of the returned token (incrementing (cref:UnsafeDepth)); disposing
    /// the token leaves the context. When [`active`](paramref) is
    /// `false` the call is a no-op (the depth is unchanged), so
    /// callers can unconditionally wrap a region with the modifier's truthiness.
    /// @param active Whether to actually enter an unsafe context.
    /// @returns A disposable token that leaves the unsafe context when disposed.
    func PushUnsafeContext(active bool = true) UnsafeContextScope {
        if active {
            UnsafeDepth++
        }
        return UnsafeContextScope(this, active)
    }

    func EndNarrowingProof() {
        NarrowedVariables.RemoveAt(NarrowedVariables.Count - 1)
    }

    /// Gets a value indicating whether a local or parameter named
    /// [`variable`](paramref) may be assigned by a closure of the
    /// enclosing function. The set is name based (a superset under shadowing)
    /// and computed once from the whole function syntax, so a closure bound
    /// later (reached through a backward edge) is still counted. Until it is
    /// computed the answer is `true` (fail-safe).
    /// @param variable The root variable.
    /// @returns `true` when a closure may assign it.
    func MayBeAssignedByClosure(variable VariableSymbol) bool -> !closureAssignedNamesComputed ||
        closureAssignedNames == nil ||
        closureAssignedNames!!.Contains(variable.Name) ||
        nilCompoundClosureWrites?.Contains(variable) == true

    /// Whether the set of closure-assigned names is computed and empty. No root can be assigned by a closure then,
    /// so the per-call kill of ADR-0208 row R15 needs no further lookup.
    func HasNoClosureAssignedNames() bool -> closureAssignedNamesComputed &&
        closureAssignedNames != nil &&
        closureAssignedNames!!.Count == 0 &&
        (nilCompoundClosureWrites?.Count ?? 0) == 0

    internal func RecordNilCompoundClosureWrite(variable VariableSymbol) {
        nilCompoundClosureWrites ??= HashSet[VariableSymbol]()
        nilCompoundClosureWrites!!.Add(variable)
    }

    /// Records the names assigned inside any function literal or local function
    /// of the enclosing function, once, from [`computeNames`](paramref).
    /// @param computeNames Computes the assigned-name set.
    func EnsureClosureAssignedNames(computeNames() -> HashSet[string]?) {
        if closureAssignedNamesComputed {
            return
        }
        // A null set means any name may be assigned (fail-safe).
        let computed = computeNames()
        if computed != nil && pointerEscapedNames != nil {
            computed.UnionWith(pointerEscapedNames!!)
        }
        closureAssignedNames = computed
        closureAssignedNamesComputed = true
    }

    /// Issue #4605: records the variable names whose address was passed to a
    /// pointer-typed parameter (`*T`), so a later unknown callable or escaped
    /// closure treats them as potentially mutated through the stored pointer.
    func RecordPointerEscapedName(name string) {
        if string.IsNullOrEmpty(name) {
            return
        }
        pointerEscapedNames ??= HashSet[string](StringComparer.Ordinal)
        pointerEscapedNames!!.Add(name)
        closureAssignedNames?.Add(name)
    }

    func RecordPointerEscapedArgument(argument BoundExpression?) {
        var current = argument
        while current is BoundConversionExpression conversion {
            current = conversion.Expression
        }
        while current is BoundUnaryExpression{Op: {Kind: BoundUnaryOperatorKind.NullAssertion}} assertion {
            current = assertion.Operand
        }
        switch current {
            case address is BoundAddressOfExpression {
                RecordPointerEscapedOperand(address.Operand)
            }
            case conditional is BoundConditionalExpression {
                RecordPointerEscapedArgument(conditional.WhenTrue)
                RecordPointerEscapedArgument(conditional.WhenFalse)
            }
            case conditionalAddress is BoundConditionalAddressExpression {
                RecordPointerEscapedOperand(conditionalAddress.WhenTrueOperand)
                RecordPointerEscapedOperand(conditionalAddress.WhenFalseOperand)
            }
            case block is BoundBlockExpression {
                RecordPointerEscapedArgument(block.Expression)
            }
        }
    }

    private func RecordPointerEscapedOperand(operand BoundExpression?) {
        var current = operand
        while true {
            current = switch current {
                case address is BoundAddressOfExpression: address.Operand
                case conversion is BoundConversionExpression: conversion.Expression
                case BoundUnaryExpression{Op: {Kind: BoundUnaryOperatorKind.NullAssertion}} assertion: assertion.Operand
                case block is BoundBlockExpression: block.Expression
                default: current
            }
            if !(current is BoundAddressOfExpression) &&
                !(current is BoundConversionExpression) &&
                !(current is BoundUnaryExpression && current.Op.Kind == BoundUnaryOperatorKind.NullAssertion) &&
                !(current is BoundBlockExpression) {
                break
            }
        }
        if current is BoundVariableExpression variable {
            RecordPointerEscapedVariable(variable.Variable)
        } else if current is BoundConditionalAddressExpression conditional {
            RecordPointerEscapedOperand(conditional.WhenTrueOperand)
            RecordPointerEscapedOperand(conditional.WhenFalseOperand)
        } else if current is BoundConditionalExpression conditionalExpr {
            RecordPointerEscapedOperand(conditionalExpr.WhenTrue)
            RecordPointerEscapedOperand(conditionalExpr.WhenFalse)
        }
    }

    private func RecordPointerEscapedVariable(variable VariableSymbol?) {
        var current = variable
        let visited = HashSet[VariableSymbol](ReferenceEqualityComparer.Instance)
        while current != nil && visited.Add(current) {
            RecordPointerEscapedName(current.Name)
            if current is not LocalVariableSymbol{RefKind: not RefKind.None} local {
                break
            }
            var origin BoundExpression? = local.ManagedReferenceOrigin
            while true {
                if origin is BoundConversionExpression conversion {
                    origin = conversion.Expression
                } else if origin is BoundUnaryExpression{Op: {Kind: BoundUnaryOperatorKind.NullAssertion}} assertion {
                    origin = assertion.Operand
                } else if origin is BoundAddressOfExpression address {
                    origin = address.Operand
                } else if origin is BoundBlockExpression block {
                    origin = block.Expression
                } else {
                    break
                }
            }
            if origin is BoundConditionalAddressExpression conditionalOrigin {
                RecordPointerEscapedOperand(conditionalOrigin.WhenTrueOperand)
                RecordPointerEscapedOperand(conditionalOrigin.WhenFalseOperand)
                break
            }
            if origin is BoundConditionalExpression conditionalExprOrigin {
                RecordPointerEscapedOperand(conditionalExprOrigin.WhenTrue)
                RecordPointerEscapedOperand(conditionalExprOrigin.WhenFalse)
                break
            }
            current = (origin as BoundVariableExpression)?.Variable
        }
    }

    func TryGetNarrowedAccessPath(
        expression BoundExpression,
        @NotNullWhen(true) out path AccessPath?,
        @NotNullWhen(true) out narrowedType TypeSymbol?
    ) bool {
        if expression is BoundVariableExpression{NarrowedType: {} variableNarrowed} variableRead {
            path = AccessPath.ForVariable(variableRead.Variable)
            narrowedType = variableNarrowed
            return true
        }
        if expression is BoundUnaryExpression{IsNarrowingUnwrap: true} unwrap {
            if unwrap.Operand is BoundVariableExpression unwrappedVariable {
                path = AccessPath.ForVariable(unwrappedVariable.Variable)
                narrowedType = unwrap.Type
                return true
            }
            if SmartCastStability.TryGetStableMemberPath(unwrap.Operand, out path, out _) {
                narrowedType = unwrap.Type
                return true
            }
            return TryGetNarrowedAccessPath(unwrap.Operand, out path, out narrowedType)
        }
        let found = SmartCastStability.TryGetStableMemberPath(expression, out path, out _)
        let stablePath = path
        if !found || stablePath == nil {
            narrowedType = nil
            return false
        }
        if expression is BoundFieldAccessExpression{NarrowedType: {} fieldNarrowed} {
            narrowedType = fieldNarrowed
            return true
        }
        if expression is BoundPropertyAccessExpression{NarrowedType: {} propertyNarrowed} {
            narrowedType = propertyNarrowed
            return true
        }
        if expression is BoundClrPropertyAccessExpression clrAccess {
            if clrAccess.NarrowedType is {} clrNarrowed {
                narrowedType = clrNarrowed
                return true
            }
            let declared = MemberLookup.GetDeclaredAccessPathType(stablePath, clrAccess.EffectiveDeclaredType)
            if !object.Equals(clrAccess.Type, declared) {
                narrowedType = clrAccess.Type
                return true
            }
        }
        narrowedType = NarrowedVariables.Query(stablePath)
        return narrowedType != nil
    }

    /// Applies the ordinary platform-type coercion at a non-null boundary.
    /// @param expression The value crossing the boundary.
    /// @param location The source location of the use.
    /// @param boundary The platform-check boundary description.
    /// @param suppressible Whether platform-check suppression applies.
    /// @returns The checked or unchanged expression.
    func InsertPlatformCheck(
        expression BoundExpression,
        location TextLocation?,
        boundary string,
        suppressible bool = true
    ) BoundExpression -> PlatformCoercion.InsertCheck(expression, location, boundary, suppressible)

    /// Enters a base or delegating-constructor argument context.
    /// @returns A token that leaves the context when disposed.
    func PushConstructorInitializerContext() ConstructorInitializerContextScope {
        ConstructorInitializerDepth++
        return ConstructorInitializerContextScope(this)
    }

    /// Leaves a base or delegating-constructor argument context.
    func LeaveConstructorInitializerContext() {
        ConstructorInitializerDepth--
    }

    /// Issue #1881. Enters an explicit `checked`/`unchecked` arithmetic context for the
    /// lifetime of the returned token; disposing the token restores the
    /// previous context (innermost nesting wins).
    /// @param isChecked Whether the entered context is checked (true) or unchecked (false).
    /// @returns A disposable token that restores the previous context when disposed.
    func PushCheckedContext(isChecked bool) CheckedContextScope {
        let saved = CheckedContextScope(this, IsCheckedContext, IsUncheckedContext)
        IsCheckedContext = isChecked
        IsUncheckedContext = !isChecked
        return saved
    }

    /// Enters the overflow context captured elsewhere, which a cast uses to
    /// bind its explicit conversion at the cast site while the operand binds
    /// in its own `checked`/`unchecked` wrapper.
    /// @param isChecked Whether the entered context is an explicit `checked` context.
    /// @param isUnchecked Whether the entered context is an explicit `unchecked` context.
    /// @returns A disposable token that restores the previous context when disposed.
    func PushCheckedContextState(isChecked bool, isUnchecked bool) CheckedContextScope {
        let saved = CheckedContextScope(this, IsCheckedContext, IsUncheckedContext)
        IsCheckedContext = isChecked
        IsUncheckedContext = isUnchecked
        return saved
    }

    /// Enters the default overflow context, which is unchecked but not explicit, for the lifetime
    /// of the returned token. Initializers that are bound away from their source context use it.
    /// @returns A disposable token that restores the previous context when disposed.
    func PushDefaultCheckedContext() CheckedContextScope {
        let saved = CheckedContextScope(this, IsCheckedContext, IsUncheckedContext)
        IsCheckedContext = false
        IsUncheckedContext = false
        return saved
    }

    /// The ambient context a channel operation should observe here, or
    /// `null` when no `scope` encloses this position
    /// (ADR-0174 D7).
    /// @returns A read of the innermost scope's `ctx`, or `null`.
    func AmbientContext() BoundExpression? -> if ScopeContexts.Count > 0 {
        BoundVariableExpression(nil, ScopeContexts.Peek())
    } else {
        default(BoundVariableExpression?)
    }

    /// Disposable token returned by (cref:PushUnsafeContext) that
    /// decrements (cref:UnsafeDepth) on disposal (ADR-0122 / issue #1014).
    struct UnsafeContextScope : IDisposable {
        private let owner BinderContext
        private let active bool

        internal init(owner BinderContext, active bool) {
            this.owner = owner
            this.active = active
        }

        /// ```xmldoc
        /// <inheritdoc />
        /// ```
        func Dispose() {
            if active {
                owner.UnsafeDepth--
            }
        }
    }

    /// Disposable token returned by (cref:PushConstructorInitializerContext).
    struct ConstructorInitializerContextScope : IDisposable {
        private let owner BinderContext?

        internal init(owner BinderContext) {
            this.owner = owner
        }

        /// ```xmldoc
        /// <inheritdoc />
        /// ```
        func Dispose() {
            if owner != nil {
                owner.LeaveConstructorInitializerContext()
            }
        }
    }

    /// Disposable token returned by (cref:PushCheckedContext) that
    /// restores the enclosing checked/unchecked context on disposal (issue #1881).
    struct CheckedContextScope : IDisposable {
        private let owner BinderContext?
        private let previous bool
        private let previousUnchecked bool

        internal init(owner BinderContext, previous bool, previousUnchecked bool) {
            this.owner = owner
            this.previous = previous
            this.previousUnchecked = previousUnchecked
        }

        /// ```xmldoc
        /// <inheritdoc />
        /// ```
        func Dispose() {
            if let target = owner {
                target.IsCheckedContext = previous
                target.IsUncheckedContext = previousUnchecked
            }
        }
    }

    shared {
        func ClrTypeExposesStaticMember(type Type?, name string) bool {
            if type == nil {
                return false
            }
            const flags = BindingFlags.Static | BindingFlags.Public
            return ClrTypeUtilities
                .SafeGetMethods(type, flags)
                .Any((member MethodInfo) -> ClrTypeUtilities.EmittedMemberNameMatches(member, name)) ||
                ClrTypeUtilities
                    .SafeGetProperties(type, flags)
                    .Any((member PropertyInfo) -> ClrTypeUtilities.EmittedMemberNameMatches(member, name)) ||
                ClrTypeUtilities
                    .SafeGetFields(type, flags)
                    .Any((member FieldInfo) -> ClrTypeUtilities.EmittedMemberNameMatches(member, name))
        }

        func ClrTypeExposesStaticCallable(type Type?, name string) bool {
            if type == nil {
                return false
            }
            const flags = BindingFlags.Static | BindingFlags.Public
            return ClrTypeUtilities
                .SafeGetMethods(type, flags)
                .Any((member MethodInfo) -> ClrTypeUtilities.EmittedMemberNameMatches(member, name)) ||
                ClrTypeUtilities
                    .SafeGetProperties(type, flags)
                    .Any(
                        (member PropertyInfo) -> ClrTypeUtilities.EmittedMemberNameMatches(member, name) &&
                            (
                                member.PropertyType.IsFunctionPointer ||
                                    ClrTypeUtilities.IsDelegateType(member.PropertyType)
                            )
                    ) ||
                ClrTypeUtilities
                    .SafeGetFields(type, flags)
                    .Any(
                        (member FieldInfo) -> ClrTypeUtilities.EmittedMemberNameMatches(member, name) &&
                            (member.FieldType.IsFunctionPointer || ClrTypeUtilities.IsDelegateType(member.FieldType))
                    )
        }

        func ImportedTypeExposesStaticMember(
            type StructSymbol,
            name string
        ) bool -> TypeMemberModel.TryGetStaticFieldIncludingInherited(type, name, out _, out _) ||
            TypeMemberModel.TryGetStaticPropertyIncludingInherited(type, name, out _, out _) ||
            !TypeMemberModel.GetMethods(type, name, MemberQuery.InheritedStatic(MemberKinds.Method)).IsDefaultOrEmpty

        func ImportedTypeExposesStaticCallable(type StructSymbol, name string) bool {
            if !TypeMemberModel
                .GetMethods(type, name, MemberQuery.InheritedStatic(MemberKinds.Method))
                .IsDefaultOrEmpty {
                return true
            }
            if TypeMemberModel.TryGetStaticFieldIncludingInherited(type, name, out var field, out _) &&
                field != nil &&
                (
                    field.Type is FunctionPointerTypeSymbol ||
                        MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(field.Type, out _)
                ) {
                return true
            }
            if TypeMemberModel.TryGetStaticPropertyIncludingInherited(type, name, out var propSym, out _) &&
                propSym != nil &&
                (
                    propSym.Type is FunctionPointerTypeSymbol ||
                        MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(propSym.Type, out _)
                ) {
                return true
            }
            return false
        }

        func NarrowedReadChangesRuntimeType(declaredType TypeSymbol, narrowedType TypeSymbol?) bool {
            if narrowedType == nil || declaredType == narrowedType {
                return false
            }
            if declaredType.TryGetPlatformUnderlying(out var platformUnderlying) && platformUnderlying == narrowedType {
                return false
            }
            if declaredType.TryGetStatedNullableUnderlying(out var nullableUnderlying) &&
                nullableUnderlying == narrowedType {
                return declaredType.IsValueTypeNullable
            }
            return !MemberLookupHandleQueries.HaveSameRuntimeClrType(declaredType, narrowedType)
        }
    }
}

internal data struct UseSiteSelectionRecorder(
    Location TextLocation,
    Record((TextLocation, object?, string?, bool) -> void)?,
    References ReferenceResolver?
) {
    internal func At(location TextLocation) UseSiteSelectionRecorder -> UseSiteSelectionRecorder(
        location,
        Record,
        References
    )

    internal func Member(member object?, displayName string? = nil, directCall bool = false) {
        if member != nil {
            Record?(Location, member, displayName, directCall)
        }
    }

    internal func Property(property object?, write bool = false) {
        Member(property)
        Member(KnownAttributes.GetUseSitePropertyAccessor(property, write))
    }

    internal func BaseConstructor(initializer BaseConstructorInitializer?) {
        Member(initializer?.ClrConstructor)
        Member(initializer?.GSharpConstructor?.Function)
    }

    internal func Awaitable(shape AwaitableShape?) {
        if shape != nil {
            Member(shape.GetAwaiterMethod)
            Property(shape.IsCompletedProperty)
            Member(shape.GetResultMethod)
        }
    }
}
